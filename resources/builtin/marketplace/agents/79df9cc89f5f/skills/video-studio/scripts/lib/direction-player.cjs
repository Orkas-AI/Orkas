'use strict';

// This function is embedded in both standalone and task-bound delivery pages.
function reviewPlayer({ board, original, review, playback, t, html, num, icon, field, figure, hydrate,
  sceneControls, compare, changes, update, status, schedule, send, $ }) {
  const cuts = structuredClone(review.shots);
  const versions = playback || [{ id: original.delivery.id, duration: original.delivery.duration }];
  const url = item => item.file ? '../../../../versions/' + encodeURIComponent(item.file) : 'final.mp4';
  const label = item => item.id.toUpperCase();
  const fps = original.fps;
  const sec = f => Number((f / fps).toFixed(3));
  const time = seconds => num(Math.floor(seconds / 60)) + ':' + num(Math.floor(seconds % 60)) + '.' +
    num(Math.floor((seconds % 1) * 100 + 0.0001));
  const name = i => board.shots[i].purpose || board.shots[i].id;
  const current = versions[0];
  let at = 0, pane = 0, position = 0, comparing = false, older = versions[1], overlay = true;
  let player, other, localUrl, frameId, root;
  const joins = { cut: t('Cut','直接切换'), match: t('Match cut','匹配转场'), action: t('Action','动作衔接'),
    sound: t('Sound bridge','声音桥接'), occlusion: t('Occlusion','遮挡转场'), reset: t('New scene','场景重置') };
  const link = item => `<a class="movie-link" href="${html(item === current && localUrl || url(item))}"
    download="${html(item.id)}.mp4">${icon('download')}${t('Download','下载')} ${html(label(item))}</a>`;
  function render() {
    const timeline = cuts.map((plan, i) => `<button data-seek="${i}" style="flex-grow:${plan.frames}"
      aria-label="${html(name(i))} ${sec(plan.start)} s">${figure(original.shots[i])}
      <span>${html(name(i))}</span><time>${sec(plan.start)} – ${sec(plan.end)} s</time></button>`).join('');
    return `<div id="cut"><div class="screening">
      <div class="cut-bar"><b>${t('Current cut','当前成片')}　${label(current)}</b>
      ${older ? `<button data-cut="compare" aria-pressed="${comparing}">${t('Compare','版本对比')}</button>` : ''}
      ${link(current)}</div>
      <div class="monitors${comparing ? ' split' : ''}">
        <div class="monitor"><video playsinline ${comparing ? '' : 'controls'} preload="auto" aria-label="${label(current)}"></video>
        <div class="caption-draft" hidden></div><b>${label(current)}</b></div>
        ${comparing ? `<div class="monitor"><video muted playsinline preload="auto" aria-label="${label(older)}"></video><b>${label(older)}</b></div>` : ''}
      </div>
      <p class="media-error" hidden></p>
      <label class="relink" hidden>${t('Open the original MP4 from this package','选择交付包中的原始 MP4')}<input type="file" accept="video/mp4"></label>
      ${comparing ? `<div class="cut-bar">
        <button data-cut="play">${t('Play both','同步播放')}</button>
        <input type="range" data-scrub aria-label="${t('Playback position','播放位置')}" min="0" max="${current.duration}" value="0" step="${1/fps}">
        </div><div class="cut-bar">
        <select data-history aria-label="${t('Earlier cut','历史成片')}">${versions.slice(1).map((v,i) =>
          `<option value="${i+1}" ${older===v?'selected':''}>${label(v)} · ${v.duration} s</option>`).join('')}</select>
        ${link(older)}<button data-cut="restore">${t('Restore this storyboard','恢复此版分镜')}</button></div>
        <p class="cut-note">${t('Audio follows the current cut. Restore creates a new draft for review.','对比时只播放当前版声音。恢复分镜会新建待确认稿。')}</p>` : ''}
      <div class="cut-bar track-head"><b>${t('Shots','分镜时间轴')}</b><time id="playhead"></time>
      <label><input type="checkbox" data-overlay ${overlay?'checked':''}>${t('Preview captions','字幕预览')}</label></div>
      <div class="filmstrip">${timeline}</div>
      <p class="cut-note">${t('Shot positions follow the delivered storyboard. Select a shot to seek.','按交付时的分镜定位，点击镜头跳转。')}</p>
      </div><aside id="inspector"></aside></div>`;
  }
  function inspect() {
    const s = board.shots[at], plan = cuts[at], frozen = s.locked || original.shots[at].locked;
    const lockedJoin = frozen || original.shots[at-1]?.locked || board.shots[at-1]?.locked;
    const text = (key, title, hint) => field(title, key, s[key], at, frozen, hint);
    const frames = (key, title, value, max, blocked = frozen) =>
      `<label>${title}<input type="number" name="${key}" min="0" max="${max}" step="1" required value="${value}"
        ${blocked ? 'readonly' : ''}></label>`;
    const tabs = [t('Shot','镜头'),t('Captions & voice','字幕与配音'),t('Transition','转场')];
    const flags = ['locked','redo'].map((key, i) => `<label><input type="checkbox" name="${key}"
        ${s[key] ? 'checked' : ''} ${(i ? frozen : s.redo) ? 'disabled' : ''}>
        ${i ? t('Request redo','申请重做') : t('Lock shot','锁定镜头')}</label>`).join('');
    let body;
    if (pane === 0) {
      body = text('feedback', t('Revision request','修改要求'),
        t('Describe what should change in this shot…','例如，让推近更平缓，保留瓶身反光。')) +
        `<div class="cut-flags">${flags}</div>` +
        compare(s) + text('action', t('Action','画面动作')) + text('camera',t('Camera','景别与运镜')) + sceneControls(s,at,frozen);
    } else if (pane === 1) {
      body = text('screen', t('Caption','字幕内容')) + text('line',t('Voiceover or dialogue','旁白或对白')) +
        text('voice',t('Voice and delivery','声音与语气'),t('E.g. a calm, low voice','例如，低声、放慢语速')) +
        `<div class="cue-row">${frames('cue_in',t('In · frame','起始帧'),s.cue_in ?? 0,s.frames-1)}
        ${frames('cue_out',t('Out · frame','结束帧'),s.cue_out ?? s.frames,s.frames)}</div>
        <small class="cue-readout"></small>`;
    } else if (!at) {
      body = `<p>${t('Select the incoming shot to edit a cut.','请选择转场后的镜头，调整与上一镜的衔接。')}</p>`;
    } else {
      const blend = review.shots[at].transition_frames;
      body = `<div class="join-pair">${figure(original.shots[at-1])}${icon('right')}${figure(original.shots[at])}</div>
        <div class="cue-row"><label>${t('Style','衔接方式')}<select name="join" ${lockedJoin ? 'disabled' : ''}>` +
        Object.entries(joins).map(([value, title]) => `<option value="${value}" ${(s.join||'cut')===value?'selected':''}>${title}</option>`).join('') +
        `</select></label>${frames('transition_frames',t('Frames','持续帧数'),blend,
          Math.min(s.frames,board.shots[at-1].frames),lockedJoin)}</div>
        <small class="cue-readout"></small>` +
        field(t('Transition notes','衔接设计'),'bridge',s.bridge,at,lockedJoin) +
        `<button data-cut="replay">${t('Replay original cut','回看原片转场')}</button>`;
    }
    const box = $('#inspector');
    box.innerHTML = `<div class="cut-bar"><span>${t('SHOT','镜头')} ${num(at+1)} / ${num(cuts.length)}</span>
      <time>${sec(plan.start)} – ${sec(plan.end)} s</time></div>
      <h2>${html(name(at))}</h2>
      <div class="cut-tabs">${tabs.map((title,i)=>`<button data-pane="${i}" aria-pressed="${i===pane}">${title}</button>`).join('')}</div>
      ${original.shots[at].locked ? `<p class="cut-note">${t('Submit the unlock separately before editing.','请先单独提交解锁申请。')}</p>` : ''}
      <div class="cut-fields">${body}</div>
      <p class="cut-note">${t('Caption preview overlays the original. Picture, transitions and voice change after production.',
        '字幕预览叠加在原片上。画面、转场和配音在重新制作后生效。')}</p>`;
    hydrate(box);
    readout();
    for (const tile of root.querySelectorAll('[data-seek]')) tile.setAttribute('aria-current', String(Number(tile.dataset.seek)===at));
    const tile = root.querySelector('[data-seek][aria-current="true"]');
    const strip = tile.parentElement;
    if (tile.offsetLeft < strip.scrollLeft || tile.offsetLeft+tile.offsetWidth > strip.scrollLeft+strip.clientWidth) {
      strip.scrollLeft = tile.offsetLeft - 6;
    }
  }
  function readout() {
    const node = $('.cue-readout');
    if (!node) return;
    const s = board.shots[at];
    const start = review.shots[at].start;
    node.textContent = pane === 1 ? t('Shot-relative frames · ','镜内帧数 · ') +
      time(sec(start + (s.cue_in ?? 0))) + ' – ' + time(sec(start + (s.cue_out ?? s.frames))) :
      sec(review.shots[at].transition_frames) + t(' s · proposed duration',' 秒 · 计划时长');
  }
  function tick() {
    if (!player) return;
    const frame = Math.floor(player.currentTime * fps + 1e-5);
    const i = cuts.findIndex(plan => frame < plan.end);
    const next = i < 0 ? cuts.length - 1 : i;
    if (next !== at && player.readyState && (!player.paused || player.seekable.length)) {
      at = next;
      inspect();
    }
    const s = board.shots[at], before = original.shots[at], f = frame - cuts[at].start;
    const cap = $('.caption-draft');
    cap.hidden = !(overlay && s.screen && f >= (s.cue_in ?? 0) && f < (s.cue_out ?? s.frames)
      && (s.screen !== before.screen || s.cue_in !== before.cue_in || s.cue_out !== before.cue_out));
    if (!cap.hidden && cap.textContent !== s.screen) cap.textContent = s.screen;
    $('#playhead').textContent = time(player.currentTime) + ' / ' + time(player.duration || current.duration);
    if (other) {
      const slider = $('[data-scrub]');
      slider.value = player.currentTime;
      const play = $('[data-cut="play"]');
      const title = player.paused ? t('Play both','同步播放') : t('Pause','暂停播放');
      if (play.textContent !== title) play.textContent = title;
    }
    if (other?.readyState && !other.seeking && Math.abs(other.currentTime - Math.min(player.currentTime,other.duration)) > (player.paused ? 0.01 : 0.1)) {
      other.currentTime = Math.min(player.currentTime, other.duration);
    }
  }
  function animate() {
    tick();
    if (player && !player.paused) frameId = requestAnimationFrame(animate);
  }
  function dispose() {
    if (!player) return;
    position = player.currentTime;
    cancelAnimationFrame(frameId);
    player.pause();
    other?.pause();
    player = other = null;
  }
  function mount() {
    root = $('#cut');
    [player, other] = root.querySelectorAll('video');
    const primary = player;
    const warn = msg => {
      if (player !== primary) return;
      $('.media-error').hidden = false;
      $('.media-error').textContent = msg;
    };
    player.onerror = () => {
      if (player !== primary) return;
      warn(t('Movie unavailable. You can still edit the storyboard.', '未找到可播放的成片，仍可编辑分镜。'));
      $('.relink').hidden = false;
    };
    player.onloadedmetadata = () => {
      if (player !== primary) return;
      if (Math.abs(player.duration - current.duration) > Math.max(0.15, 2/fps)) {
        warn(t('Duration differs from the delivered movie. Check the file.', '所选视频时长与交付记录不符，请核对文件。'));
        $('.relink').hidden = false;
      }
      player.currentTime = Math.min(position, player.duration);
      tick();
    };
    player.ontimeupdate = player.onseeked = player.onseeking = tick;
    player.onplay = () => {
      cancelAnimationFrame(frameId);
      animate();
      if (other) other.play().catch(() => warn(t('Replay to synchronize.', '请重新播放以同步。')));
    };
    player.onpause = () => {
      if (player !== primary) return;
      other?.pause();
      tick();
    };
    if (other) {
      other.onerror = () => warn(t('Earlier movie unavailable.','历史视频不可用。'));
      other.onloadeddata = tick;
      other.src = url(older);
      player.onratechange = () => { if (other) other.playbackRate = player.playbackRate; };
    }
    player.src = localUrl || url(current);
    inspect();
    tick();
    const rebuild = () => {
      dispose();
      root.outerHTML = render();
      hydrate($('#cut'));
      mount();
    };
    root.addEventListener('input', e => {
      e.stopPropagation();
      const el = e.target;
      if (el.hasAttribute('data-scrub')) {
        player.currentTime = el.valueAsNumber;
        return tick();
      }
      if (el.type === 'textarea') {
        board.shots[at][el.name] = el.value;
        update();
        tick();
      }
    });
    root.addEventListener('change', e => {
      e.stopPropagation();
      const el = e.target;
      if (el.type === 'file') {
        if (!el.files[0]) return;
        if (localUrl) URL.revokeObjectURL(localUrl);
        localUrl = URL.createObjectURL(el.files[0]);
        return rebuild();
      }
      if (el.hasAttribute('data-history')) { older = versions[Number(el.value)]; return rebuild(); }
      if (el.hasAttribute('data-overlay')) { overlay = el.checked; return tick(); }
      const s = board.shots[at];
      if (el.type === 'number') {
        const value = el.valueAsNumber;
        if (!el.validity.valid || !Number.isSafeInteger(value)
          || (el.name === 'cue_in' && value >= (s.cue_out ?? s.frames))
          || (el.name === 'cue_out' && value <= (s.cue_in ?? 0))) {
          inspect();
          return status(t('Check the frame range. The previous value was kept.', '请检查帧数范围，已保留上一次的值。'));
        }
        s[el.name] = value;
      } else if (el.name === 'join') {
        s.join = el.value;
        if (board.production && !['match','action','occlusion'].includes(s.join)) s.carry = 'none';
        if (s.join === 'cut') s.transition_frames = 0;
      } else if (el.type === 'checkbox') s[el.name] = el.checked;
      else return;
      schedule();
      update();
      if (el.type !== 'number') inspect();
      readout();
      tick();
    });
    root.addEventListener('focusin', e => {
      if (e.target.closest('#inspector') && e.target.matches('input,textarea,select')) player.pause();
    });
    root.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.cut === 'play') {
        if (player.paused) player.play().catch(() => warn(t('Movie unavailable.', '成片不可用。')));
        else player.pause();
      } else if (b.dataset.seek !== undefined) {
        player.pause();
        at = Number(b.dataset.seek);
        position = cuts[at].start / fps;
        if (player.readyState) player.currentTime = position;
        inspect();
        tick();
      } else if (b.dataset.pane !== undefined) {
        pane = Number(b.dataset.pane);
        inspect();
      } else if (b.dataset.cut === 'replay') {
        player.currentTime = Math.max(0, cuts[at].start/fps - 1);
        player.play().catch(() => warn(t('Movie unavailable.', '成片不可用。')));
      } else if (b.dataset.cut === 'compare') {
        comparing = !comparing;
        rebuild();
      } else if (b.dataset.cut === 'restore') {
        if (changes() || original.shots.some(s => s.locked)) {
          return status(t('Resolve edits and unlock shots first.', '请先处理本地修改并解锁镜头。'));
        }
        if (window.confirm(label(older) + ' · ' + t('Request this storyboard as a new review draft? All movies are kept.',
          '申请将此版分镜恢复为新的待确认稿？所有成片都会保留。'))) {
          send({ op: 'revise', base: original.revision, changes: [], restore: older.id });
        }
      }
    });
  }
  return { render, mount, dispose };
}

const playerCss = `
@media screen{
main:has(#cut) .intro{padding:20px 0 12px}main:has(#cut) h1{font-size:clamp(24px,2.6vw,36px)}
main:has(#cut) .meta{margin-top:8px}
#cut{display:grid;grid-template-columns:minmax(0,1.95fr) minmax(340px,1fr);align-items:start;gap:28px;padding:20px 0}
#cut>*{min-width:0}.cut-bar,.movie-link,.cut-flags,.cut-tabs,.cue-row,.join-pair{display:flex;align-items:center;gap:12px}
.cut-bar{min-height:34px;font-size:14px;flex-wrap:wrap;gap:6px 13px}
.cut-bar button,#cut select,#cut input[type=number]{font:inherit;color:inherit;padding:5px 11px;min-height:33px;border:1px solid var(--line);border-radius:6px;background:white}
.cut-bar button[aria-pressed=true]{background:var(--ink);color:white}
.cut-bar time,.cut-bar span,.filmstrip time,.cue-readout{font:13px/1.5 var(--mono);font-variant-numeric:tabular-nums;color:var(--muted)}
.cut-bar b{margin-right:auto}.cut-bar label{display:flex;align-items:center;gap:4px;color:#655b51;font-size:13px}
.movie-link{gap:5px;color:var(--accent);text-decoration:none;font-weight:600}.movie-link:hover{text-decoration:underline}
.monitors{display:grid;grid-template-columns:1fr;overflow:hidden;border-radius:10px;background:#151311;margin:12px 0}
.monitors.split{grid-template-columns:1fr 1fr;gap:3px}
@media(min-width:951px) and (max-height:880px){main:has(#cut) .intro{padding:12px 0 7px}main:has(#cut) h1{font-size:28px}
 main:has(#cut) .meta{margin-top:5px}#cut{padding:12px 0}}.monitor{min-width:0;position:relative}
.monitor video{display:block;width:100%;aspect-ratio:var(--ratio);max-height:clamp(270px,calc(100vh - 520px),600px);object-fit:contain}
@media(min-width:951px){.monitors:not(.split) .monitor{overflow:hidden}.monitors:not(.split) video{max-height:clamp(300px,calc(100vh - 498px),600px)}}
.monitor b{position:absolute;left:12px;top:12px;pointer-events:none;background:#14100ad9;border-radius:5px;color:white;padding:3px 10px;font:600 14px/1.5 var(--mono)}
.monitors:not(.split) b{display:none}
.caption-draft{pointer-events:none;position:absolute;bottom:23%;left:50%;transform:translateX(-50%);color:white;font-size:clamp(14px,1.6vw,26px);
 background:#16130ed9;border-radius:4px;padding:2px 12px;text-align:center;width:max-content;max-width:86%;max-height:52%;overflow:auto;white-space:pre-line}
#cut [data-scrub]{flex:1;cursor:pointer;width:auto;min-width:75px}
.track-head{margin-top:10px}.track-head b{margin-right:0}.track-head time{margin-right:auto}
.filmstrip{display:flex;gap:7px;overflow:auto;position:relative;padding:4px 0 5px;scrollbar-width:thin}
.filmstrip button{position:relative;isolation:isolate;display:flex;flex-direction:column;align-items:flex-start;justify-content:flex-end;gap:3px;
 flex-basis:0;min-width:108px;height:94px;border-radius:8px;overflow:hidden;color:white;border:2px solid transparent;padding:10px;text-align:left;background:#191715}
.filmstrip button[aria-current=true]{border-color:var(--warm);box-shadow:inset 0 0 0 2px #fff4e6}
.filmstrip button:hover:enabled{color:white;border-color:var(--warm)}.filmstrip button:focus-visible{outline-offset:-4px}
#cut figure{border-radius:5px;aspect-ratio:16/9}#cut figure>*{width:100%;height:100%;object-fit:cover}#cut figcaption{display:none}
#cut .filmstrip figure{position:absolute;inset:0;z-index:-2;aspect-ratio:auto;height:100%}
.filmstrip figure:after{content:"";position:absolute;inset:0;background:linear-gradient(#16120e00,#120d0899 56%,#130e09ed)}
.filmstrip time{color:#fffdf7;font-size:12px}.filmstrip span{white-space:nowrap;max-width:100%;text-overflow:ellipsis;overflow:hidden}
#inspector{padding:18px 21px 20px;border:1px solid var(--line);background:#fffefa;border-radius:12px}
#inspector .cut-bar{justify-content:space-between;min-height:20px}#inspector .cut-bar span{color:var(--accent);font-weight:650}
#inspector h2{font:600 24px/1.35 var(--serif);margin:7px 0 14px}
.cut-tabs{padding:4px;border-radius:8px;gap:3px;background:#f0ede6;margin-bottom:19px}
.cut-tabs button{flex:1 1 auto;padding:7px 4px;font-size:14px;border:0;background:none;color:var(--muted)}
.cut-tabs button[aria-pressed=true]{color:var(--ink);background:white;box-shadow:0 1px 3px #44342224}
.cut-fields{display:grid;gap:15px}#inspector textarea{background:white;padding:9px 10px;line-height:1.55;border:1px solid var(--line);max-height:140px;font-size:14px}
#inspector .field-feedback textarea{min-height:80px}#inspector .field>span:first-child{color:#534a42}
.cut-flags{gap:18px;font-size:14px;flex-wrap:wrap}.cut-flags input{margin-left:0}
.cue-row label,.join-pair figure{flex:1;min-width:0;font-size:13px;font-weight:600}.join-pair svg{flex:none}
#cut .cue-row :is(input,select){width:100%;display:block;margin-top:6px;font-weight:400;font-size:15px}
.cut-note,.media-error,.relink{font-size:13px;line-height:1.6;margin-top:10px;color:var(--muted)}
#inspector .cut-note{margin-top:18px;padding-top:14px;border-top:1px solid var(--line)}
.media-error,.relink{color:var(--accent)}.relink input{width:100%;height:auto}
@container (max-width:950px){#cut{gap:16px;grid-template-columns:minmax(0,1fr) minmax(270px,.86fr)}#inspector{padding:15px}.filmstrip button{padding:6px}}
@container (max-width:650px){#cut{grid-template-columns:1fr;padding-top:12px}.monitors.split{grid-template-columns:1fr}.split video{max-height:31vh}
 .filmstrip button{min-width:102px;height:76px;font-size:13px}.filmstrip time{font-size:11px}
 .cut-bar{gap:7px;font-size:13px}.track-head{gap:5px}.track-head time{font-size:11px}.cut-bar label{font-size:12px}
 .cut-tabs button{font-size:13px}#inspector textarea{font-size:16px}#inspector h2{font-size:22px}}
}`;

module.exports = { reviewPlayer, playerCss };
