'use strict';

// Single source for printable documents, clipboard text, the workbook and the
// editable page. Rebuild from the current fields on export, including drafts.
function handoff(board, review, draft, prompt, strategy) {
  const markdown = value => String(value ?? '').replace(/([\\\x60*_[\]<>|#!])/g, '\\$1').replace(/\r\n?|\n/g, '  \n');
  function csv(value) {
    const s = String(value ?? '');
    return '"' + (/^[\s\uFEFF]*[=+@\-]/.test(s) ? "'" : '') + s.replace(/"/g, '""') + '"';
  }
  function time(frame, fps) {
    const seconds = Math.floor(frame / fps);
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, frame % fps]
      .map(n => String(n).padStart(2, '0')).join(':');
  }
  const zh = board.language.split('-')[0] === 'zh';
  const t = (en, cn) => zh ? cn : en;
  const labels = {
    action: t('Action', '画面动作'), camera: t('Camera', '景别与运镜'), line: t('Voice', '台词或旁白'),
    sound: t('Sound', '声音设计'), bridge: t('Transition', '衔接设计'), screen: t('On screen', '屏幕文字'),
    start: t('First frame', '首帧'), end: t('Last frame', '尾帧'), purpose: t('Purpose', '镜头目的'),
  };
  const notes = { AXIS: '核对运动方向是否需要反转', POSITION: '检查匹配点位置', SUBJECT: '核对动作主体',
    ANCHOR: '未测得可靠的匹配点，请核对前后两帧的同一特征', CROP: '请检查平移后是否露边或裁掉主体',
    BRIDGE: '补充前后镜的共同动作、形状或声音', FRAMING: '补充景别与运镜', ENDS: '补充起止画面',
    REFERENCE: '核对主体参考图或规划关键帧', CUE: '注明声音或留白', CROWDED: '台词可能超时，建议精简或延长镜头' };
  const selected = board.looks.find(look => look.id === board.look);
  const styled = board.shots.some(s => s.style);
  const lookLabel = styled ? t('Base look', '基础风格') : t('Lighting & colours', '光线与配色');
  const range = s => time(s.start, board.fps) + ' – ' + time(s.end, board.fps);
  const heading = t('STORYBOARD', '导演分镜') + '  /  ' + String(board.number).padStart(2, '0');
  const stamp = board.aspect + '  ·  ' + board.fps + ' fps  ·  ' + time(review.frames, board.fps);
  const savedStatus = board.delivery ? t('Delivered ', '已交付 ') + board.delivery.id
    : { review: t('Awaiting storyboard review', '分镜待确认'), produce: t('Storyboard approved', '分镜已确认'),
    document: t('Document only', '仅交付文稿') }[board.next];
  const status = draft ? t('Local draft · pending import', '本地草稿 · 待回传') : savedStatus;
  const subjects = new Map(board.subjects.map(row => [row.id, row]));
  const cast = board.subjects.map(row => row.id + ' · ' + row.look + (row.asset ? ' [' + row.asset + ']' : ''));
  const md = ['# ' + markdown(board.title), heading + ' · ' + stamp + ' · ' + status,
    (styled ? lookLabel + ' · ' : '') + markdown(selected.name || selected.id) + ' · ' + markdown(selected.light),
    t('Frames start at zero. End frames are exclusive.', '从第 0 帧起算，区间不含结束帧。'), ...cast.map(markdown)];
  const csvRows = [[t('Shot', '镜号'), t('In', '入点'), t('Out', '出点'), t('Frames', '帧数'), 'FPS',
    ...Object.values(labels), t('Subjects', '主体'), t('References', '参考图'), t('Look', '风格'),
    t('Locked', '锁定'), t('Redo requested', '申请重做'), t('Start frame', '起始帧'), t('End frame (exclusive)', '结束帧（不含）'),
    t('Transition frames', '转场帧数'), t('Transition start', '转场起始帧'), t('Transition end (exclusive)', '转场结束帧（不含）'),
    t('Start zoom', '起始缩放'), t('End zoom', '结束缩放'), t('Alignment', '对齐方式'),
    t('Outgoing feature', '前镜特征'), t('Incoming feature', '后镜特征')]];
  function feature(side) {
    const n = value => Number(value.toFixed(1));
    const offset = side.offset.map(v => n(v * 100) + '%').join(', ');
    return side.asset + ' · ' + t('centre', '中心') + ' (' + n(side.x) + ', ' + n(side.y) + ') · '
      + n(side.width) + ' × ' + n(side.height) + ' px · ' + t('luma ', '亮度 ') + n(side.luma)
      + ' · ' + t('suggested shift', '建议平移') + ' (' + offset + ') · ' + t('gain ', '增益 ') + side.gain;
  }

  const fields = {
    goal: t('Objective', '传播目标'), audience: t('Audience & placement', '受众与渠道'),
    concept: t('Creative idea', '创意主张'), story: t('Story arc', '故事梗概'),
    art: t('Art direction', '美术说明'), music: t('Music & rhythm', '音乐与节奏'),
    voice: t('Voice direction', '配音指导'), materials: t('Sources & usage notes', '素材与使用说明'),
    edit: t('Editing direction', '剪辑节奏'), notes: t('Reviewer notes', '审阅意见'),
  };
  const titles = [t('Creative brief', '创意简报'), t('Screenplay', '文学剧本'), t('Art direction', '美术与角色'),
    t('Storyboard', '可视分镜'), t('Shot sheet', '技术分镜表'), t('Sound design', '声音设计'),
    t('Shot prompts', '镜头提示词'), t('References', '参考素材'), t('Edit plan', '剪辑与转场'), t('Review', '检查报告')];
  const files = ['brief.md', 'screenplay.md', 'art.md', 'script.md', 'shots.xlsx', 'sound.md', 'prompts.md',
    'references.md', 'edit.md', 'checks.md'];
  const c = board.creative || {};
  const line = (label, value) => value ? '**' + label + '**  ' + markdown(value) : '';
  const text = key => line(fields[key], c[key]);
  const sectionTitle = (i, title) => '# ' + markdown(board.title) + ' / ' + String(i + 1).padStart(2, '0') + '  ' + title;
  const docs = titles.map((title, i) => [sectionTitle(i, title), heading + ' · ' + stamp + ' · ' + status]);
  const [brief, story, art, , , sound, prompts, references, edit, checks] = docs;
  const named = (label, value) => value && label + ' · ' + value;
  const summary = Object.keys(fields).map(key => named(fields[key], c[key])).filter(Boolean).join('\n');
  const task = [board.title + ' · ' + stamp + ' · ' + status, summary,
    named(lookLabel, [selected.light, ...selected.palette].join(' · ')), ...cast];
  const absent = t('Unspecified', '待补充');
  brief.push(...['goal', 'audience', 'concept'].map(key => line(fields[key], c[key] || absent)),
    text('story'), '## ' + t('Sequence', '叙事节拍'));
  story.push(text('story'));
  art.push(text('art'), ...board.looks.map(item => markdown([item.id === board.look ? '✓' : '○',
    item.name || item.id, item.light, ...item.palette].join(' · '))), ...cast.map(markdown));
  if (styled) art.push('## ' + t('Style by shot', '各镜头实际风格'));
  sound.push(text('music'), text('voice'));
  prompts.push(t('Writing treatment', '提示词风格') + ' · ' + board.model);
  references.push(text('materials'), ...cast.map(markdown));
  const previews = new Map(board.previews);
  for (const [id, path] of previews) references.push(markdown(id) + ' → ' + path);
  if (!previews.size) references.push(t('No shared stills.', '没有可分享的预览图。'));
  edit.push(text('edit'), t('Frame ranges are half-open.', '所有帧区间均不含结束帧。'));
  const reviewNote = draft ? t('Original checks below. Import edits to recheck.', '下方是原版检查，回传修改后重新检查。')
    : t('Planning checks only. Verify actual cuts on the rendered video.', '计划检查只针对分镜。实际切点需在成片中复查。');
  const findings = review.findings.map(f => ({ id: f.shot, message:
    (f.pair?.join(' → ') || f.shot) + ' · ' + (zh ? notes[f.code] : f.code + ' · ' + f.fix) }));
  const release = !draft && board.delivery;
  const visual = { has_findings: t('Review needed', '有待复核项'), no_findings: t('No flags in sampled frames', '抽检未发现问题'),
    stale: t('Recheck changed footage', '素材已变更，需重查'), not_checked: t('Not checked', '尚未检查') };
  const result = release ? [
    'MP4 · ' + [release.id, release.duration + ' s', release.canvas, release.fps && release.fps + ' fps',
      release.lufs != null && release.lufs + ' LUFS'].filter(Boolean).join(' · '),
    'SHA-256 · ' + release.sha256, t('Timeline visual review', '时间线画面检查') + ' · ' + (visual[release.visual] || release.visual),
    ...release.warnings.map(code => t('Warning', '提示') + ' · ' + code),
    ...release.accepted.map(code => t('Accepted finding', '已接受的问题') + ' · ' + code),
  ] : [];
  const methodNames = { video: t('Video generation','视频生成'), edit: t('Reuse footage','复用素材'),
    animate: t('Still animation','图片运镜'), code: t('Code animation','代码动画') };
  const carryNames = { none: t('Independent shot','独立起镜'), reference: t('Reference frame','参考尾帧'),
    first_frame: t('Use tail as first frame','尾帧接首帧'), motion: t('Continue motion','延续运动') };
  if (board.production) {
    csvRows[0].push(t('Production method','制作方式'), t('Continuity','镜头衔接'), t('Source','源素材'),
      t('Acceptance','验收要求'), t('Credit limit','积分上限'), t('Retries','重试上限'));
    const risk = { LOW_DETAIL: t('Low detail','细节不足'), LIGHT: t('Brightness shift','亮度变化'),
      SCALE: t('Scale change','主体占比变化'), POSITION: t('Framing shift','构图偏移'), DUPLICATE: t('Repeated frame','重复帧'),
      REVERSAL: t('Direction change','运动反向'), JUMP: t('Abrupt change','画面跳变') };
    if (!draft && board.inspection?.ok) {
      for (const row of board.inspection.joins) result.push([row.shot, t('Cut at frame ','切点帧 ') + row.frame,
        t('Luma ','亮度 ') + row.outgoing.luma + ' → ' + row.incoming.luma,
        ...row.flags.map(code => risk[code] || code)].join(' · '));
      if (board.inspection.next_index) result.push(t('Further cuts still need review.', '其余切点待检查。'));
    } else if (!draft && board.inspection) result.push(t('Cut evidence unavailable.', '未取得成片切点数据。'));
    if (board.check_locked?.length) result.push(t('Review joins with locked shots · ', '复核锁定镜头的衔接 · ') + board.check_locked.join(', '));
  }
  checks.push(text('notes'), ...result, reviewNote,
    ...findings.map(f => markdown(f.message)), ...board.shots.filter(s => s.redo).map(s => s.id + ' · ' + t('Redo pending', '待重做')));
  if (!findings.length) checks.push(t('No planning flags.', '未发现分镜规则问题。'));
  const voiceLabel = t('Voice direction', '声音与语气');
  const requestLabel = t('Revision request', '修改要求');
  const cueLabel = t('Caption and voice', '字幕与配音时段');
  const audioRows = [[csvRows[0][0], ...csvRows[0].slice(1, 3), labels.line, labels.sound, labels.screen, voiceLabel]];
  const promptRows = [[csvRows[0][0], titles[7], titles[6]]];
  const cards = board.shots.map((shot, i) => {
    const plan = review.shots[i];
    const section = String(i + 1).padStart(2, '0') + ' / ' + shot.id;
    const names = shot.subjects.map(ref => subjects.get(ref).id).join(' · ');
    const refs = [...new Set([...plan.references.map(row => row.asset), shot.still].filter(Boolean))].join(', ');
    const window = plan.join?.window;
    const match = plan.join?.match;
    const alignment = { center: t('Centre', '中心对齐'), top: t('Top edge', '上沿对齐'), bottom: t('Bottom edge', '下沿对齐') }[match?.align];
    const sides = match?.status === 'measured' ? [feature(match.outgoing), feature(match.incoming)] : [];
    const timing = [
      plan.frames + t(' frames ', ' 帧 ') + '[' + plan.start + ', ' + plan.end + ')',
      t('Zoom ', '缩放 ') + plan.zoom.join('× → ') + '×',
      t('Transition ', '转场 ') + plan.transition_frames + t(' frames', ' 帧') +
        (plan.transition_frames ? ' [' + window.join(', ') + ')' : ''),
      alignment,
    ].filter(Boolean).join(' · ');
    const evidence = sides.map((s, index) => (index ? t('Incoming', '后镜') : t('Outgoing', '前镜')) + ' · ' + s);
    const warning = match && !sides.length ? t('No reliable match. Check the frames.', notes.ANCHOR) : '';
    const look = shot.style?.palette ? shot.style : selected;
    const styleName = look.name || look.id;
    const description = shot.style ? [styleName, shot.style.brief, ...look.palette].filter(Boolean).join(' · ') : styleName;
    if (styled) art.push(line(shot.id, description));
    csvRows.push([shot.id, time(plan.start, board.fps), time(plan.end, board.fps), shot.frames, board.fps,
      ...Object.keys(labels).map(key => shot[key]), names, refs, styleName, +!!shot.locked, +!!shot.redo,
      plan.start, plan.end, plan.transition_frames, window?.[0], window?.[1], ...plan.zoom, alignment, sides[0] || warning, sides[1]]);
    md.push('## ' + section + '  ·  ' + range(plan), markdown(names), markdown(timing),
      styled && line(t('Style', '风格'), description),
      ...[...evidence, warning].filter(Boolean).map(markdown),
      ...Object.keys(labels).filter(key => shot[key]).map(key => '**' + labels[key] + '**  ' + markdown(shot[key])));
    const cue = '## ' + section + ' · ' + range(plan);
    const role = shot.dialogue ? t('Dialogue', '对白') : t('Voiceover', '旁白');
    const opening = shot.scene || shot.action;
    brief.push(markdown(shot.id + ' · ' + (shot.purpose || opening)));
    story.push(cue, markdown(opening), line(role, shot.line), line(labels.screen, shot.screen));
    const from = time(plan.start + (shot.cue_in ?? 0), board.fps);
    const to = time(plan.start + (shot.cue_out ?? shot.frames), board.fps);
    const span = shot.cue_in !== undefined || shot.cue_out !== undefined ? from + ' – ' + to : '';
    sound.push(cue, line(cueLabel, span), line(role, shot.line), line(voiceLabel, shot.voice),
      line(labels.sound, shot.sound || absent), line(labels.screen, shot.screen));
    const words = prompt(board, shot, shot.subjects.map(key => subjects.get(key)), selected.light);
    const binding = plan.image_ids.map((id, j) => 'Image ' + (j + 1) + ' → ' + id).join(' · ');
    prompts.push(cue, markdown(binding), markdown(words));
    const framing = shot.framing && 'F' + shot.framing.frame + ' · ' + previews.get(shot.framing.asset);
    references.push(cue, markdown([names, binding, shot.still && previews.get(shot.still), framing].filter(Boolean).join(' · ') || '—'));
    const join = i ? [plan.join.from + ' → ' + shot.id, shot.join, shot.bridge,
      t('Inspect', '检查帧') + ' ' + plan.join.inspect_frames.join(' / ')].filter(Boolean).join(' · ') : '';
    edit.push(cue, line(requestLabel, shot.feedback), markdown(join), markdown(timing), ...evidence.map(markdown), markdown(warning),
      markdown([shot.start, shot.end].filter(Boolean).join(' → ')));
    let route;
    if (board.production) {
      const { method, carry, engine } = strategy(board, shot);
      const production = ({ three: 'Three.js', blender: 'Blender', hybrid: 'Three.js → Blender' })[engine] || methodNames[method];
      route = [production, i && carryNames[carry], shot.source,
        shot.limit !== undefined && shot.limit + t(' credits max',' 积分上限')].filter(Boolean).join(' · ');
      csvRows.at(-1).push(production, carryNames[carry], shot.source, shot.accept, shot.limit, shot.retries);
      edit.push(markdown(route), line(t('Acceptance','验收要求'), shot.accept));
      md.push(markdown(route), line(t('Acceptance','验收要求'), shot.accept));
    }
    const copy = [section + ' · ' + range(plan), route, named(t('Acceptance','验收要求'), shot.accept), named(labels.purpose, shot.purpose),
      named(t('Scene', '场景'), shot.scene), ...['action', 'camera', 'start', 'end'].map(key => named(labels[key], shot[key])),
      binding, named(t('Prompt', '提示词'), words), named(labels.bridge, join), timing,
      named(requestLabel, shot.feedback), named(voiceLabel, shot.voice), named(cueLabel, span),
      named(role, shot.line), named(labels.screen, shot.screen), named(labels.sound, shot.sound),
      shot.locked && t('Locked', '已锁定'), shot.redo && t('Redo requested', '待重做')].filter(Boolean).join('\n');
    task.push(copy);
    audioRows.push([shot.id, from, to, shot.line, shot.sound, shot.screen, shot.voice]);
    promptRows.push([shot.id, binding, words]);
    return { timing, route, join, evidence, warning, words, binding, copy, range: range(plan) };
  });
  docs[3] = md;
  const output = {};
  for (const [i, name] of files.entries()) {
    if (i !== 4) output[name] = docs[i].filter(Boolean).join('\n\n') + '\n';
  }
  output['handoff.md'] = task.filter(Boolean).map(block => block.split(/\r?\n/).map(markdown).join('  \n')).join('\n\n') + '\n';
  output['shots.csv'] = '\uFEFF' + csvRows.map(row => row.map(csv).join(',')).join('\r\n') + '\r\n';
  const sheets = [[titles[4], csvRows], [titles[5], audioRows], [titles[6], promptRows]];
  return { labels, fields, titles, files, status, savedStatus, stamp, output, sheets, cards, findings, reviewNote, result,
    copy: task.filter(Boolean).join('\n\n') };
}

module.exports = { handoff };
