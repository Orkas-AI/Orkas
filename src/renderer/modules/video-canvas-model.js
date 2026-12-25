// The video canvas's view model: what the film is made of, where everything stands, what the user
// has changed and what the next step is. No DOM, i18n or IPC, so it is tested directly
// (test/renderer/video-canvas.test.ts). The panel that draws it is video-canvas.js.
(function (global) {
  /** A production has one product, so its card has a fixed key (features/video_canvas.ts). */
  const PRODUCT_CARD_KEY = 'product';
  const MIN_ZOOM = 0.2;
  const MAX_ZOOM = 2.5;

  /** Whether a response still belongs to the conversation that asked. Navigation can
   *  overtake IPC, and a late reply must not fill this panel with another conversation. */
  function acceptsResponse(activeCid, requestedCid) {
    return !!requestedCid && String(activeCid || '') === String(requestedCid);
  }

  /** The product gets its card once there is something on it to read. */
  function showsProduct(production) {
    return !!(production && production.product && (production.product.facts || []).length);
  }

  /** Whether a video's page places this ledger row itself, where the canvas cannot swap it. */
  function placedByPage(production, assetId) {
    return !!production && (production.videos || []).some((video) => (video.placed_by_page || []).includes(assetId));
  }

  /** Change zoom keeping the world point under this screen point where it is. */
  function zoomAround(view, zoom, pointX, pointY) {
    const next = clampZoom(zoom);
    const worldX = (pointX - view.x) / view.zoom;
    const worldY = (pointY - view.y) / view.zoom;
    return { x: pointX - worldX * next, y: pointY - worldY * next, zoom: next };
  }

  /** The order with one id moved by `delta` places, or null if it cannot move that way. */
  function moveInOrder(order, id, delta) {
    const from = order.indexOf(id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= order.length) return null;
    const next = order.slice();
    next.splice(from, 1);
    next.splice(to, 0, id);
    return next;
  }

  /** A pasted product link: the whole text is one web address, nothing else. */
  function pastedUrl(text) {
    const value = String(text || '').trim();
    if (!/^https?:\/\/\S+$/i.test(value)) return '';
    try {
      return new URL(value).hostname ? value : '';
    } catch (_) {
      return '';
    }
  }

  /** The version to play: the one the user picked while it exists, otherwise the newest. */
  function versionToShow(versions, pickedId) {
    const list = versions || [];
    return list.find((version) => version.id === pickedId) || list[list.length - 1] || null;
  }

  function jobKey(job) {
    return [job.dir, job.video_id || '', job.kind, job.shot || ''].join('|');
  }

  /** The cards a take was made from, in the order its call named them, among those on the canvas. */
  function takeRefs(production, take) {
    const cards = [...((production && production.assets) || []), ...((production && production.shots) || [])];
    return ((take && take.refs) || []).flatMap((ref) => {
      const card = cards.find((item) => item.key === ref.card);
      return card ? [{ card, role: ref.role }] : [];
    });
  }

  /** The part an input plays by its place (decided 2026-11-10): with frames, the first opens the
   *  video and the second ends it; anything else is a reference. */
  function inputRole(method, index) {
    if (method !== 'frames') return 'reference';
    return index === 0 ? 'first_frame' : index === 1 ? 'last_frame' : 'reference';
  }

  /** How a take was made, as its panel first shows it: on frames if one opened it. */
  function takeMethod(take) {
    return ((take && take.refs) || []).some((ref) => ref.role === 'first_frame') ? 'frames' : 'references';
  }

  /** The card a ledger row shows on: footage on its own card, a take on its shot's. */
  function cardOfAsset(production, assetId) {
    const assets = (production && production.assets) || [];
    const shots = (production && production.shots) || [];
    return assets.find((card) => card.id === assetId)
      || shots.find((card) => (card.results || []).some((take) => take.asset_id === assetId))
      || null;
  }

  /** Pictures that can join a shot's inputs: not among them yet, and images only where only
   *  images go (a still, or frames). */
  function inputCandidates(cards, options) {
    const skip = new Set((options && options.exclude) || []);
    const imagesOnly = !!(options && options.imagesOnly);
    return (cards || []).filter((card) => !skip.has(card.key) && (!imagesOnly || card.kind === 'image'));
  }

  function formatSeconds(seconds) {
    const value = Math.round(Number(seconds) * 10) / 10;
    return Number.isFinite(value) ? String(value) : '0';
  }

  /** End offset of the first line already carrying `instruction`, else -1. */
  function instructionLineEnd(text, instruction) {
    if (!instruction) return -1;
    let offset = 0;
    for (const line of text.split('\n')) {
      if (line.startsWith(instruction)) return offset + line.length;
      offset += line.length + 1;
    }
    return -1;
  }

  /** Where an instruction lands in the composer, and where the caret goes.
   *
   *  Several clicks before one send build up one message, so each adds a line rather than
   *  replacing what is there. `short` drops the video's name, for a run of lines about one
   *  video, which is safe only while no other video was named more recently. Clicking the
   *  same entry twice moves the caret to its line instead of writing it again. `lines` go
   *  under the instruction, with the caret left on the instruction for the user's words. */
  function mergeComposerInstruction(input) {
    const current = String((input && input.current) || '');
    const full = String((input && input.full) || '').trim();
    const short = String((input && input.short) || '').trim();
    const production = String((input && input.production) || '').trim();
    const others = Array.isArray(input && input.otherProductions) ? input.otherProductions : [];
    const lines = (Array.isArray(input && input.lines) ? input.lines : []).map((item) => String(item || '').trim()).filter(Boolean);
    const withLines = (line) => (lines.length ? `${line}\n${lines.join('\n')}` : line);
    if (!full) return { value: current, selectionStart: current.length };
    const base = current.replace(/\s+$/, '');
    if (!base) return { value: withLines(full), selectionStart: full.length };
    for (const existing of [full, short]) {
      const end = instructionLineEnd(base, existing);
      if (end >= 0) return { value: current, selectionStart: end };
    }
    const namedAt = production ? base.lastIndexOf(production) : -1;
    const anotherNamedLater = namedAt >= 0 && others.some((other) => {
      const name = String(other || '').trim();
      return !!name && name !== production && base.lastIndexOf(name) > namedAt;
    });
    const line = short && namedAt >= 0 && !anotherNamedLater ? short : full;
    return { value: `${base}\n${withLines(line)}`, selectionStart: base.length + 1 + line.length };
  }

  /** The lengths offered for a new shot VideoStudio decides how to make, in seconds. */
  const AGENT_SHOT_SECONDS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 35, 40, 45];

  /** A new shot with no model picked by name. In a film VideoStudio decides how it is made, drawn in
   *  code or generated (decided 2026-12-23). */
  function leftToAgent(draft) {
    return draft.kind === 'video' && !draft.choice;
  }

  /** The shots an Update leaves to VideoStudio, new ones and ones to make again, each with its place
   *  in the film as it will be. `order` is the film's shots: one with no scene yet has no `id`, and
   *  one that failed stays out. */
  function agentShots(told, order, production, video) {
    const keys = new Set(told.map(({ draft }) => draft && draft.key));
    const film = order.filter((entry) => entry.id || keys.has(entry.key));
    const placeOf = (key) => film.findIndex((entry) => entry.key === key) + 1;
    const line = (words) => String(words || '').replace(/\s+/g, ' ').trim();
    const named = (use) => ({ name: (cardOfAsset(production, use.asset_id) || {}).label || use.asset_id, id: use.asset_id, role: 'reference' });
    return told.map(({ item, draft, remake }) => {
      if (draft) {
        return {
          n: placeOf(draft.key), id: draft.id, seconds: shotSeconds({ kind: 'draft', draft }), text: line(draft.prompt),
          footage: draft.inputs.map((input, index) => ({ name: input.label, id: input.asset_id, role: inputRole(draft.method, index) })),
        };
      }
      const { action, camera } = item.scene.design || {};
      const kept = shotUses(production, video, item, remake);
      return {
        again: true, n: placeOf(item.key), id: item.id, seconds: Number(formatSeconds(item.scene.duration_sec)),
        text: action === item.id ? '' : line(action), camera: line(camera), footage: kept.map(named),
        without: shotUses(production, video, item, null).filter((use) => !kept.some((other) => other.key === use.key)).map(named),
      };
    });
  }

  /** What the user's Update asks of VideoStudio, as the user's message, or '' when the app
   *  renders the video itself. Product facts are said in the video's own words (2026-11-09), and
   *  narration changed here, or the video's voice, is voiced again (2026-11-11); both in the words
   *  the product owner confirmed. Shots (`agentShots`) are made as the scenes of their ids, which is
   *  how a new one's card gives way to it. */
  function agentUpdateMessage(card, translate, shots = []) {
    const linesOf = ({ n, id, seconds, text, camera, footage, without = [] }) => [
      translate('video_canvas.new_shots_message_shot', { n, id, seconds, text }).trimEnd(),
      ...(camera ? [translate('video_canvas.remake_message_camera', { text: camera })] : []),
      ...footage.map((input) => translate('video_canvas.new_shots_message_footage', {
        name: input.role === 'reference' ? input.name : `${input.name} · ${translate(`video_canvas.take.role.${input.role}`)}`, id: input.id,
      })),
      ...without.map(({ name, id: asset }) => translate('video_canvas.remake_message_without', { name, id: asset })),
    ];
    const parts = [];
    const facts = (card && card.product_changes) || [];
    if (facts.length) {
      parts.push(translate('video_canvas.update_message', {
        name: card.label,
        changes: facts.map((change) => translate('video_canvas.update_message_change', { before: change.before, after: change.after })).join('\n'),
      }));
    }
    const voice = card && card.voice_wanted;
    const lines = ((card && card.narration_changes) || [])
      .map((change) => translate('video_canvas.narration_message_change', { n: change.position, id: change.scene, text: change.text }));
    if (voice) lines.push(translate('video_canvas.narration_message_voice', { voice: voice.name, route: voice.route_ref, ref: voice.voice_ref }));
    if (lines.length) {
      parts.push(translate(parts.length ? 'video_canvas.narration_message_also' : 'video_canvas.narration_message', {
        name: card.label,
        changes: lines.join('\n'),
        revoice: translate(voice ? 'video_canvas.narration_message_new_voice' : 'video_canvas.narration_message_same_voice'),
      }));
    }
    for (const [kind, list] of [['remake', shots.filter((shot) => shot.again)], ['new', shots.filter((shot) => !shot.again)]]) {
      if (list.length) parts.push(translate(`video_canvas.${kind}_shots_message`, { name: card.label, shots: list.flatMap(linesOf).join('\n') }));
    }
    return parts.join('\n');
  }

  /** What another version can be made from, as the canvas shows it: the footage, then the
   *  shots, by the names on their cards (decided 2026-11-11). */
  function versionMaterials(production) {
    if (!production) return [];
    return [
      ...(production.assets || []).map((card) => ({ kind: 'footage', name: String(card.label || '').trim() })),
      ...(production.shots || []).map((card) => ({ kind: 'shot', name: String(card.label || '').trim() })),
    ].filter((item) => item.name);
  }

  function clampZoom(zoom) {
    return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
  }

  // ── What the film is made of ─────────────────────────────────────────

  /** Where a new shot stands in a film while it waits to be made, kept with the card positions. */
  function filmSlotKey(videoId, draftId) {
    return `film:${videoId}:${draftId}`;
  }

  /** The film's shots in order: the scenes of its timeline, or its storyboard's shots before it has
   *  one, with the new shots not made yet where the user put them. */
  function filmShots(production, video) {
    if (!production || !video) return [];
    const plan = new Map(((video.board && video.board.shots) || []).map((shot) => [shot.id, shot]));
    const rows = (video.scenes || []).length
      ? video.scenes.map((scene) => ({ key: `scene:${scene.id}`, kind: 'scene', id: scene.id, scene, plan: plan.get(scene.id) || null }))
      : [...plan.values()].map((shot) => ({ key: `scene:${shot.id}`, kind: 'plan', id: shot.id, scene: null, plan: shot }));
    const waiting = (production.drafts || []).flatMap((draft) => {
      const at = draft.kind === 'video' && (production.layout || {})[filmSlotKey(video.id, draft.id)];
      return at ? [{ slot: at.x, draft }] : [];
    }).sort((a, b) => a.slot - b.slot);
    for (const { slot, draft } of waiting) {
      rows.splice(Math.max(0, Math.min(slot, rows.length)), 0, { key: draft.key, kind: 'draft', id: draft.id, draft });
    }
    return rows;
  }

  /** A shot with no picture yet: it shows what it will be. */
  function isPaper(item) {
    return item.kind !== 'scene' || !(item.scene.media_path || item.scene.frame_path);
  }

  /** A shot in the cut that VideoStudio has yet to make. */
  const isPlannedOnly = (item) => item.kind === 'scene' && isPaper(item) && !!(item.scene.design && item.scene.design.pending);

  /** How long a shot runs, in seconds. A new shot without a length runs the default five. */
  function shotSeconds(item, video) {
    if (item.kind === 'scene') return item.scene.duration_sec;
    if (item.kind === 'draft') return item.draft.duration > 0 ? item.draft.duration : 5;
    const fps = (video && video.board && video.board.fps) || 30;
    return (item.plan.frames || 0) / fps;
  }

  /** The generated result a scene shows, with its card, or null for footage and drawn pages. */
  function takeOf(production, item) {
    if (item.kind !== 'scene' || !String(item.scene.source || '').startsWith('shot:')) return null;
    const card = ((production && production.shots) || []).find((shot) => shot.key === item.scene.source);
    const take = card && card.results.find((result) => result.asset_id === item.scene.asset_id);
    return take ? { card, take } : null;
  }

  /** Pictures the user can give a shot: the footage, and generated stills no film shows as a shot
   *  of its own. A still made for others to use is footage to them. */
  function footageOf(production, video) {
    if (!production) return [];
    const shown = new Set((video ? video.scenes || [] : []).map((scene) => scene.source));
    const used = new Set([...(production.shots || []), ...(production.drafts || [])].flatMap((card) => card.uses || []));
    const stills = (production.shots || []).filter((card) => card.results.length
      && card.results[card.results.length - 1].kind === 'image' && (used.has(card.key) || !shown.has(card.key)));
    return [...(production.assets || []), ...stills];
  }

  /** Beside the film: scenes taken out of it, generated clips no film shows, and new shots or
   *  stills not placed in one. */
  function spareShots(production, video) {
    if (!production) return [];
    const shown = new Set((production.videos || []).flatMap((item) => (item.scenes || []).map((scene) => scene.source)));
    const film = new Set(filmShots(production, video).map((item) => item.key));
    // A clip whose scene was just taken out is there once, as the scene that can go back.
    const removed = new Set(((video && video.removed_scenes) || []).map((scene) => scene.source));
    const elsewhere = new Set((production.videos || []).filter((item) => item !== video)
      .flatMap((item) => filmShots(production, item).filter((row) => row.kind === 'draft').map((row) => row.key)));
    return [
      ...((video && video.removed_scenes) || []).map((removed) => ({ key: `removed:${removed.key}`, kind: 'removed', id: removed.key, removed })),
      ...(production.shots || []).filter((card) => card.results.length && !shown.has(card.key) && !removed.has(card.key)
        && card.results[card.results.length - 1].kind === 'video').map((card) => ({ key: card.key, kind: 'shot', id: card.shot, card })),
      ...(production.drafts || []).filter((draft) => !film.has(draft.key) && !elsewhere.has(draft.key))
        .map((draft) => ({ key: draft.key, kind: 'draft', id: draft.id, draft })),
    ];
  }

  // ── Making a shot again ──────────────────────────────────────────────
  // What the user changed about a finished shot waits here until they update the video. `pending`
  // holds only what differs from how the shot was made, so putting something back clears it.

  /** Only what differs from how the take was made, or null when nothing does. */
  function cleanPending(production, take, pending, currentChoice) {
    if (!pending) return null;
    const words = (value) => String(value || '').trim();
    const params = take.params || {};
    const own = new Set(takeRefs(production, take).map(({ card }) => card.key));
    const added = [...new Set(pending.added || [])].filter((id) => {
      const card = cardOfAsset(production, id);
      return card && !own.has(card.key);
    });
    const removed = [...new Set(pending.removed || [])].filter((key) => own.has(key));
    const next = {
      ...(pending.prompt !== undefined && words(pending.prompt) !== words(take.prompt) ? { prompt: pending.prompt } : {}),
      ...(added.length ? { added } : {}),
      ...(removed.length ? { removed } : {}),
      ...(pending.method && pending.method !== takeMethod(take) ? { method: pending.method } : {}),
      ...(pending.choice && pending.choice !== currentChoice ? { choice: pending.choice } : {}),
      ...(pending.resolution && pending.resolution !== params.resolution ? { resolution: pending.resolution } : {}),
      ...(typeof pending.audio === 'boolean' && pending.audio !== params.audio ? { audio: pending.audio } : {}),
      ...(pending.length > 0 ? { length: pending.length } : {}),
      ...(pending.again ? { again: true } : {}),
    };
    return Object.keys(next).length ? next : null;
  }

  /** The same for a shot with no request to make it from. Its words are in the film at once, so `was`
   *  keeps the ones it was made to, and it is made again until they are back. */
  function cleanRemake(production, video, item, pending) {
    const own = new Set(shotUses(production, video, item, null).map((use) => use.key));
    const design = item.scene.design || {};
    const was = Object.fromEntries(Object.entries(pending.was || {}).filter(([slot, words]) => String(design[slot] || '').trim() !== String(words || '').trim()));
    const added = [...new Set(pending.added || [])].filter((id) => {
      const card = cardOfAsset(production, id);
      return card && !own.has(card.key);
    });
    const removed = [...new Set(pending.removed || [])].filter((key) => own.has(key));
    const next = {
      ...(Object.keys(was).length ? { was } : {}), ...(added.length ? { added } : {}), ...(removed.length ? { removed } : {}),
    };
    return Object.keys(next).length ? next : null;
  }

  /** The inputs a change asks for, as the redo channels take them, or nothing if untouched. */
  function pendingInputs(pending) {
    if (!pending || !(pending.method || pending.added || pending.removed)) return undefined;
    return {
      ...(pending.method ? { method: pending.method } : {}),
      added: (pending.added || []).slice(),
      ...(pending.removed ? { removed: pending.removed.slice() } : {}),
    };
  }

  /** The settings a change asks for. A longer shot is made at the next length its service offers. */
  function pendingSettings(pending, durations) {
    if (!pending) return undefined;
    const longer = pending.length > 0
      ? (durations || []).filter((seconds) => seconds >= pending.length).sort((a, b) => a - b)[0] || Math.ceil(pending.length) : 0;
    const settings = {
      ...(pending.resolution ? { resolution: pending.resolution } : {}),
      ...(typeof pending.audio === 'boolean' ? { audio: pending.audio } : {}),
      ...(longer ? { duration: longer } : {}),
    };
    return Object.keys(settings).length ? settings : undefined;
  }

  /** The pictures a shot is made from, in order: a take's own without what was taken out, then what
   *  was added; a new shot's; the ones a shot no model made shows; or those its storyboard names.
   *  `method` gives each its part. */
  function shotUses(production, video, item, pending) {
    if (item.kind === 'draft') {
      return item.draft.inputs.map((input, index) => ({ key: input.card, asset_id: input.asset_id, role: inputRole(item.draft.method, index) }));
    }
    const made = takeOf(production, item);
    const removed = new Set((pending && pending.removed) || []);
    const added = ((pending && pending.added) || []).flatMap((id) => {
      const card = cardOfAsset(production, id);
      return card ? [{ key: card.key, asset_id: id, added: true }] : [];
    });
    if (made && !(item.kind === 'scene' && isPaper(item))) {
      const own = takeRefs(production, made.take).filter(({ card }) => !removed.has(card.key)).map(({ card }) => ({ key: card.key }));
      const method = (pending && pending.method) || takeMethod(made.take);
      return [...own, ...added].map((use, index) => ({ ...use, role: inputRole(method, index) }));
    }
    const { source, asset_id: asset, placed = [] } = item.scene || {};
    const shown = [...(source ? [{ key: source, asset_id: asset, role: 'picture' }] : []), ...placed.flatMap((id) => {
      const card = cardOfAsset(production, id);
      return card && card.key !== source ? [{ key: card.key, asset_id: id, role: 'picture' }] : [];
    })];
    return [...(shown.length ? shown : planUses(production, video, item.plan)).filter((use) => !removed.has(use.key)), ...added.map((use) => ({ ...use, role: 'picture' }))];
  }

  /** The pictures a storyboard names for a shot. */
  function planUses(production, video, plan) {
    if (!plan) return [];
    const subjects = ((video && video.board && video.board.subjects) || []).filter((subject) => (plan.subjects || []).includes(subject.id));
    const ids = new Set([plan.still, plan.framing && plan.framing.asset, plan.source, ...subjects.map((subject) => subject.asset)].filter(Boolean));
    return [...ids].flatMap((id) => {
      const card = cardOfAsset(production, id);
      return card ? [{ key: card.key, asset_id: id, role: 'reference' }] : [];
    });
  }

  // ── What changed since the version the film was last put together as ──

  /** What a film showed when a version of it was put together, to compare with later. */
  function filmRecord(video) {
    return {
      version: ((video.versions || [])[video.versions.length - 1] || {}).id || '',
      scenes: (video.scenes || []).map((scene) => ({
        id: scene.id,
        asset: scene.asset_id || '',
        from: scene.trim ? scene.trim.start : 0,
        sec: scene.duration_sec,
        words: JSON.stringify((scene.texts || []).map((text) => [text.slot, text.value])),
      })),
    };
  }

  /** From when to when a version shows a shot, in seconds. It starts a little into the first frame,
   *  where the one before it cannot show. */
  function partOf(record, id) {
    const index = record ? record.scenes.findIndex((scene) => scene.id === id) : -1;
    if (index < 0) return null;
    const start = record.scenes.slice(0, index).reduce((sum, scene) => sum + scene.sec, 0);
    return { from: start + 0.04, to: start + record.scenes[index].sec };
  }

  /** The scenes a film changed since `record`, by what happened to each. */
  function changedScenes(record, video) {
    const now = new Map(filmRecord(video).scenes.map((scene) => [scene.id, scene]));
    const before = new Map(record.scenes.map((scene) => [scene.id, scene]));
    const changes = [];
    for (const [id, scene] of now) {
      const old = before.get(id);
      if (!old) changes.push({ id, what: 'in' });
      else {
        if (old.asset !== scene.asset) changes.push({ id, what: 'picture' });
        else if (old.from !== scene.from || Math.abs(old.sec - scene.sec) > 0.001) changes.push({ id, what: 'length' });
        if (old.words !== scene.words) changes.push({ id, what: 'words' });
      }
    }
    for (const id of before.keys()) if (!now.has(id)) changes.push({ id, what: 'out' });
    const kept = (from, other) => [...from.keys()].filter((id) => other.has(id)).join('|');
    if (kept(before, now) !== kept(now, before)) changes.push({ id: '', what: 'order' });
    return changes;
  }

  /** What the next Update takes in: how many changes, or null when the film is known to differ from
   *  its last version but not in how much. `waiting` is the shots still to be made. */
  function filmChanges(video, record, waiting) {
    const told = (video.product_changes || []).length + (video.narration_changes || []).length + (video.voice_wanted ? 1 : 0);
    const known = record && record.version === filmRecord(video).version ? changedScenes(record, video).length : null;
    if (video.current === false && known === null) return { any: true, count: null };
    // A shot that waits can be all that changed: its words are in the film already.
    const count = (video.current === false ? Math.max(waiting ? 0 : 1, known) : 0) + told + waiting;
    return { any: count > 0, count };
  }

  // ── The next step ────────────────────────────────────────────────────

  /** The one thing to do next, as the bar under the film says it. */
  function nextStep(state) {
    const { video, busy, run, job, items, changes, waiting } = state;
    if (!video) return { kind: busy ? 'working' : 'none' };
    // The film can be watched and changed again while its files are packed for download.
    if (job && job.status === 'running' && job.phase !== 'package') {
      return { kind: 'rendering', phase: job.phase, progress: typeof job.progress === 'number' ? job.progress : null };
    }
    if (run) return run.putting || !run.total ? { kind: 'rendering', phase: 'queue', progress: null }
      : { kind: 'making', done: run.done, total: run.total, stopping: !!run.stopped };
    if (busy) {
      // A shot the page draws has no picture before the film does, but nobody is making it.
      const planned = items.filter((item) => item.kind !== 'draft');
      const left = planned.filter((item) => item.kind === 'plan' || isPlannedOnly(item)).length;
      return { kind: 'working', ...(left && left < planned.length ? { done: planned.length - left, total: planned.length } : {}) };
    }
    if (job && job.status === 'review' && job.review) return { kind: 'held' };
    if (video.boardUnavailable) return { kind: 'stale' };
    if (state.unsaved) return { kind: state.staged ? 'staged' : 'unsaved' };
    const { board } = video;
    if (board && board.next === 'review' && board.confirm !== false && !board.outdated) return { kind: 'confirm' };
    if (job && job.status === 'failed') return { kind: 'failed', code: job.code || '' };
    const renderable = !!video.id && (video.scenes || []).length > 0 && (!board || board.timeline);
    if (!(video.versions || []).length) {
      return renderable && !items.some(isPlannedOnly)
        ? { kind: 'first', waiting } : { kind: 'talk' };
    }
    if (renderable && changes.any) return { kind: 'changed', count: changes.count, waiting };
    return { kind: 'ready', packing: !!job && job.phase === 'package' };
  }

  /** A provider preflight is required for each shot. A recovered request needs no new dispatch. */
  function generationCheck(quotes) {
    if (quotes.some((quote) => !quote)) return undefined;
    const refused = quotes.find((quote) => quote.ok === false);
    if (refused) return { ok: false, code: refused.code || 'quote_failed' };
    if (quotes.some((quote) => !quote.sufficient)) return { ok: false, code: 'route_unavailable' };
    return { ok: true, newRequests: quotes.filter((quote) => !quote.resume).length };
  }

  // ── Where everything stands ──────────────────────────────────────────
  // The film's shots run left to right and top to bottom, like writing. A finished film plays above
  // them, or beside them when it is tall. Nothing is drawn around the two: distance alone sets what
  // is not in the film apart. Footage stands down the left where there is room, else in rows on top. Sizes are in board units; `iz` text and
  // controls keep their size on screen at any zoom.

  const SHOT_GAP = 16;
  /** Under each picture: its number, name and length. */
  const SHOT_LABEL = 68;
  /** How far past the film's edge a shot can be let go and still land in it. */
  const DROP_ROOM = 24;
  const FOOTAGE = { width: 132, height: 92, gap: 16 };
  /** Around the board on screen: its sides, the film's heading, and the bar under it. */
  const EDGE = { side: 20, top: 56, bottom: 94 };
  /** Over the footage on a stacked board: its heading. */
  const TOP = 40;
  /** Between footage and the film under it: the film's heading, which keeps its size on screen and
   *  stands closer to the film than to the footage. */
  const HEADING = 60;
  const NOTE_WIDTH = 304;
  /** Kept free on the right of a wide board for a shot's note, so opening one moves nothing. */
  const NOTE_ROOM = NOTE_WIDTH + 26;
  const WIDE = 960;
  const NARROW = 600;
  const FIT_ZOOM = 1.15;

  function shotSize(ratio) {
    const shape = ratio > 0 ? Math.max(0.4, Math.min(2.6, ratio)) : 16 / 9;
    return shape >= 1 ? { width: 320, height: Math.round(320 / shape), shape } : { width: Math.round(327 * shape), height: 327, shape };
  }

  /** With no film to play yet, the columns that let the words be largest. */
  function paperColumns(count, size, width, height) {
    let best = 2;
    let zoom = 0;
    for (const columns of [2, 3, 4, 5]) {
      const next = Math.min(
        (width - NOTE_ROOM - EDGE.side) / (columns * (size.width + SHOT_GAP) + 184 - SHOT_GAP),
        (height - EDGE.top - EDGE.bottom) / (Math.ceil(count / columns) * (size.height + SHOT_LABEL) - 34),
      );
      if (next > zoom * 1.02) {
        zoom = next;
        best = columns;
      }
    }
    return best;
  }

  function filmLayout({ width, height, ratio, shots, spare = 0, footage = 0, monitor = false, expanded = false }) {
    const size = shotSize(ratio);
    const tall = size.shape < 0.8;
    const mode = width >= WIDE ? 'wide' : width >= NARROW ? 'stacked' : 'narrow';
    const wide = mode === 'wide';
    const count = Math.max(1, shots);
    let columns;
    // A tall film plays beside its shots wherever the panel has the width for both.
    const beside = monitor && tall && mode !== 'narrow';
    if (!wide) columns = beside ? (count <= 9 ? 3 : 4) : (tall ? 3 : 2) + (mode === 'narrow' ? 0 : 1);
    else if (monitor || tall) columns = count <= 9 ? 3 : count <= 16 ? 4 : 5;
    else columns = paperColumns(count, size, width, height);
    columns = Math.min(columns, Math.max(count, tall ? 3 : 2));
    const rows = Math.ceil(count / columns);
    // A video made with ffmpeg alone has no shots to lay out: only its screen.
    const empty = !shots;
    const gridWidth = columns * size.width + (columns - 1) * SHOT_GAP;
    const gridHeight = empty ? 0 : rows * (size.height + SHOT_LABEL) - 28;
    const besideHeight = Math.min(Math.max(gridHeight - SHOT_LABEL + 28, 560), wide ? Infinity : 760);
    const gridX = beside ? besideHeight * size.shape + 28 : 0;
    const filmWidth = gridX + gridWidth;
    // A stacked board fills the panel's width, so its scale is known before its height is.
    const stackedZoom = Math.min(FIT_ZOOM, (width - 2 * EDGE.side) / filmWidth);
    const heading = HEADING / stackedZoom;

    // Footage and its "Add" tile, one cell each. Rows on top stop at two until the user opens them.
    const pitchX = FOOTAGE.width + FOOTAGE.gap;
    const pitchY = FOOTAGE.height + FOOTAGE.gap;
    const perRow = Math.max(2, Math.floor((filmWidth + FOOTAGE.gap) / pitchX));
    const cellsIn = (room) => {
      const shown = expanded || footage <= room ? footage : room - 1;
      return { shown, cells: shown + (shown < footage ? 1 : 0) + 1 };
    };
    const above = wide ? 0 : Math.ceil(cellsIn(perRow * 2 - 1).cells / perRow) * pitchY + heading;
    let screen = null;
    let gridY = 0;
    if (beside) screen = { x: 0, y: 0, width: besideHeight * size.shape, height: besideHeight };
    else if (monitor) {
      // On a stacked board it takes the height the shots leave, so the whole film shows at once
      // where it can, and stays large enough to watch where it cannot.
      const left = (height - TOP - EDGE.bottom) / stackedZoom - above - gridHeight - 20;
      const screenHeight = wide ? gridWidth / size.shape
        : Math.min(gridWidth / size.shape, Math.max((height * (tall ? 0.42 : 0.3)) / stackedZoom, Math.min(left, (height * 0.5) / stackedZoom)));
      const screenWidth = screenHeight * size.shape;
      screen = { x: (gridWidth - screenWidth) / 2, y: 0, width: screenWidth, height: screenHeight };
      gridY = screenHeight + 26;
    }
    const area = {
      width: filmWidth,
      height: empty && screen ? screen.height : Math.max(gridY + gridHeight - 6, beside ? screen.height : 0),
    };
    const slot = (index) => ({
      x: gridX + (index % columns) * (size.width + SHOT_GAP),
      y: gridY + Math.floor(index / columns) * (size.height + SHOT_LABEL),
    });

    const perColumn = Math.max(4, Math.floor((area.height + FOOTAGE.gap) / pitchY));
    const { shown, cells } = cellsIn((wide ? perColumn : perRow) * 2 - 1);
    const footageColumns = wide ? Math.min(2, Math.ceil(cells / perColumn)) : perRow;
    const footageRows = Math.ceil(cells / footageColumns);
    const footageAt = (index) => (wide
      ? { x: -52 - FOOTAGE.width - (footageColumns - 1 - (index % footageColumns)) * pitchX, y: Math.floor(index / footageColumns) * pitchY }
      : { x: (index % perRow) * pitchX, y: -layout.room - (footageRows - Math.floor(index / perRow)) * pitchY + FOOTAGE.gap });

    const spareRows = Math.max(2, Math.floor((area.height + SHOT_LABEL) / (size.height + SHOT_LABEL)));
    const spareAt = (index) => (wide
      ? { x: area.width + 56 + Math.floor(index / spareRows) * (size.width + SHOT_GAP), y: (index % spareRows) * (size.height + SHOT_LABEL) }
      : { x: gridX + (index % columns) * (size.width + SHOT_GAP), y: area.height + layout.room + Math.floor(index / columns) * (size.height + SHOT_LABEL) });

    const layout = {
      mode, tall, beside, size, columns, rows, area, screen, slot, spareAt, footageAt, shown, stackedZoom,
      gridX, gridY, count: shots,
      /** Kept for a heading over and under the film of a stacked board (headingRoom). */
      room: heading,
      headings: wide ? 0 : spare ? 2 : 1,
      get bounds() {
        const first = footageAt(0);
        const film = {
          left: wide ? first.x : 0,
          top: wide ? 0 : first.y,
          right: area.width,
          bottom: Math.max(area.height, wide ? footageRows * pitchY : 0),
        };
        const all = { ...film };
        for (let index = 0; index < spare; index += 1) {
          const at = spareAt(index);
          all.right = Math.max(all.right, at.x + size.width);
          all.bottom = Math.max(all.bottom, at.y + size.height + 40);
        }
        return { film, all };
      },
      // Where the film ends for a note: at its last shot, not at the columns kept for more of them. A screen
      // over the shots is as wide as all of them.
      noteEdge: monitor && !beside ? filmWidth : gridX + Math.min(count, columns) * (size.width + SHOT_GAP) - SHOT_GAP,
      // The middle of the film on screen, clear of the room kept for a note.
      middle: wide ? (EDGE.side + width - NOTE_ROOM) / 2 : width / 2,
    };
    return layout;
  }

  /** The room a heading needs at this scale. Its words do not shrink with the board, so further out
   *  than a stacked board opens it takes more of it. */
  function headingRoom(layout, zoom) {
    return HEADING / Math.min(layout.stackedZoom, zoom);
  }

  /** The view a film opens in. A wide board shows all of it; a stacked one fills the width and
   *  starts at the top. With `everything`, all of it whatever the panel's shape. */
  function filmView(layout, viewport, everything = false) {
    if (layout.mode !== 'wide' && !everything) {
      const zoom = layout.stackedZoom;
      return { x: (viewport.width - layout.area.width * zoom) / 2, y: TOP - layout.bounds.film.top * zoom, zoom };
    }
    const box = everything ? layout.bounds.all : layout.bounds.film;
    const aside = everything ? EDGE.side : NOTE_ROOM;
    const width = Math.max(80, viewport.width - aside - EDGE.side);
    const height = Math.max(80, viewport.height - EDGE.top - EDGE.bottom);
    // The headings between take the same room at any scale; the rest shrinks to fit beside them.
    const fixed = layout.headings * HEADING;
    const scaled = box.bottom - box.top - layout.headings * layout.room;
    const zoom = clampZoom(Math.min(width / (box.right - box.left), Math.max(1, height - fixed) / scaled, FIT_ZOOM));
    const top = layout.headings ? box.top + layout.room - headingRoom(layout, zoom) : box.top;
    // More than fits at the smallest scale starts at its top.
    const spareRoom = (room, taken) => Math.max(0, room - taken) / 2;
    return {
      x: EDGE.side + spareRoom(width, (box.right - box.left) * zoom) - box.left * zoom,
      y: EDGE.top + spareRoom(height, scaled * zoom + fixed) - top * zoom,
      zoom,
    };
  }

  /** Where a shot let go of here lands: a place in the film, or outside it. */
  function dropPlace(layout, x, y) {
    const { area, gridX, gridY, size, columns, rows, count } = layout;
    if (x < -DROP_ROOM || x > area.width + DROP_ROOM || y < gridY - DROP_ROOM || y > area.height + DROP_ROOM) return { outside: true };
    const row = Math.max(0, Math.min(rows - 1, Math.floor((y - gridY) / (size.height + SHOT_LABEL))));
    const column = Math.max(0, Math.min(columns, Math.round((x - gridX) / (size.width + SHOT_GAP))));
    return { index: Math.min(count, row * columns + column), row };
  }

  /** The line from a piece of footage to a shot that uses it. It runs in the gaps between shots, so
   *  it never crosses a picture: to the margin, along the row's gap, and down onto the shot. */
  function linkRoute(layout, footageIndex, target) {
    const { mode, size, area, gridX, gridY, beside } = layout;
    const from = layout.footageAt(footageIndex);
    const wide = mode === 'wide';
    const trunk = -15;
    const start = wide
      ? [from.x + FOOTAGE.width, from.y + FOOTAGE.height / 2] : [from.x + FOOTAGE.width / 2, from.y + FOOTAGE.height];
    const points = [start, ...(wide ? [] : [[start[0], start[1] + 8]]), [trunk, wide ? start[1] : start[1] + 8]];
    if (target.spare && wide) {
      const below = area.height + 16;
      const gap = target.x - SHOT_GAP / 2;
      const side = target.y + size.height / 2;
      points.push([trunk, below], [gap, below], [gap, side], [target.x, side]);
      return points;
    }
    const across = target.y - (target.row ? 12 : 11);
    if (beside && target.row) points.push([trunk, gridY - 10], [gridX - 14, gridY - 10], [gridX - 14, across]);
    else points.push([trunk, across]);
    points.push([target.x + size.width / 2, across], [target.x + size.width / 2, target.y]);
    return points;
  }

  /** A path through these points with its corners rounded. */
  function roundedPath(points, radius = 9) {
    let path = `M${points[0][0]} ${points[0][1]}`;
    for (let index = 1; index < points.length - 1; index += 1) {
      const [before, corner, after] = [points[index - 1], points[index], points[index + 1]];
      const into = Math.hypot(corner[0] - before[0], corner[1] - before[1]);
      const out = Math.hypot(after[0] - corner[0], after[1] - corner[1]);
      if (!into || !out) continue;
      const bend = Math.min(radius, into / 2, out / 2);
      const enter = [corner[0] - ((corner[0] - before[0]) / into) * bend, corner[1] - ((corner[1] - before[1]) / into) * bend];
      const leave = [corner[0] + ((after[0] - corner[0]) / out) * bend, corner[1] + ((after[1] - corner[1]) / out) * bend];
      path += `L${enter[0]} ${enter[1]}Q${corner[0]} ${corner[1]} ${leave[0]} ${leave[1]}`;
    }
    const last = points[points.length - 1];
    return `${path}L${last[0]} ${last[1]}`;
  }

  /** Where a note goes: beside what it describes, never over it, inside the board. */
  function notePlace({ layout, view, viewport, card, height }) {
    if (layout.mode === 'narrow') return { sheet: true };
    const left = view.x + card.x * view.zoom;
    const top = view.y + card.y * view.zoom;
    const right = left + card.width * view.zoom;
    let x = right + 14;
    if (layout.mode === 'wide' && !card.spare) {
      // In the room kept for it, right of the film.
      x = Math.max(x, Math.min(view.x + layout.noteEdge * view.zoom + 14, viewport.width - NOTE_WIDTH - 12));
    }
    if (x + NOTE_WIDTH > viewport.width - 10) x = left - NOTE_WIDTH - 14;
    // Neither side has room: over the half of the board the card is not in.
    if (x < 10) x = (left + right) / 2 < viewport.width / 2 ? viewport.width - NOTE_WIDTH - 12 : 12;
    const y = Math.max(12, Math.min(top - 6, viewport.height - height - EDGE.bottom + 6));
    return { x: Math.round(x), y: Math.round(y) };
  }

  global.VideoCanvasViewModel = {
    PRODUCT_CARD_KEY,
    EDGE,
    FOOTAGE,
    NOTE_WIDTH,
    acceptsResponse,
    showsProduct,
    placedByPage,
    takeRefs,
    inputRole,
    takeMethod,
    cardOfAsset,
    inputCandidates,
    clampZoom,
    zoomAround,
    moveInOrder,
    pastedUrl,
    versionMaterials,
    AGENT_SHOT_SECONDS,
    leftToAgent,
    agentShots,
    agentUpdateMessage,
    versionToShow,
    jobKey,
    formatSeconds,
    mergeComposerInstruction,
    filmSlotKey,
    filmShots,
    isPaper,
    isPlannedOnly,
    shotSeconds,
    takeOf,
    footageOf,
    spareShots,
    cleanPending,
    cleanRemake,
    pendingInputs,
    pendingSettings,
    shotUses,
    filmRecord,
    partOf,
    changedScenes,
    filmChanges,
    nextStep,
    generationCheck,
    filmLayout,
    headingRoom,
    filmView,
    dropPlace,
    linkRoute,
    roundedPath,
    notePlace,
  };

  // Test bridge: pure functions only, no DOM/i18n/IPC (see PC/CLAUDE.md).
  if (typeof module !== 'undefined' && typeof module.exports === 'object') {
    module.exports = global.VideoCanvasViewModel;
  }
}(typeof window !== 'undefined' ? window : globalThis));
