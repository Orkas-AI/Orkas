// The video canvas: a film laid out the way it plays. Its shots stand in order under
// the finished version, with the footage beside them and one next step below (PATTERNS P23).
// What it knows comes from the work on disk: features/video_canvas.ts reads it, features/
// video_canvas_jobs.ts makes and renders it, video-canvas-model.js works out what to show, and
// video-canvas-board.js draws the storyboard's own tools and documents.
(function (global) {
  const _log = typeof createLogger === 'function'
    ? createLogger('video-canvas')
    : { debug() {}, info() {}, warn() {}, error() {} };
  const VM = global.VideoCanvasViewModel;
  const DRAG_THRESHOLD_PX = 5;
  /** A shot being moved shrinks to this, so the place it would take stays in view. */
  const CARRIED = 0.55;
  const REFRESH_AFTER_TURN_MS = 600;
  const SAVE_AFTER_TYPING_MS = 800;
  const SAVE_AFTER_STEPS_MS = 450;
  const KEY_PAN_PX = 48;
  /** Shots made at once while a video updates. */
  const MADE_AT_ONCE = 3;
  /** A new shot is made at this until the user picks another (features/video_canvas_jobs.ts). */
  const DRAFT_RESOLUTION = '720p';
  /** A new shot as it starts: Auto, with nothing a model has to be told. */
  const NEW_SHOT_SETTINGS = { choice: '', resolution: DRAFT_RESOLUTION, audio: false, method: 'references' };
  const TEMPLATES = ['unboxing', 'closeup', 'promo'];
  /** Who confirming a storyboard, and an update only the Agent can make, go to (main:
   *  tool-catalog VIDEO_STUDIO_AGENT_ID). */
  const VIDEO_STUDIO_RECIPIENT = { kind: 'agent', id: '79df9cc89f5f', name: 'VideoStudio' };

  let _cid = '';
  let _lifetime = 0;
  let _data = null;
  let _dir = '';
  /** The film shown: one at a time. */
  let _videoKey = '';
  /** The card whose note is open, and the note's page. */
  let _noteKey = '';
  let _page = 'main';
  /** The shots the next message is about. */
  const _picked = new Set();
  let _layout = null;
  let _changes = { any: false, count: 0, ids: new Set() };
  let _allFootage = false;
  let _readSeq = 0;
  let _lastRead = null;
  let _writes = 0;
  let _openRequest = 0;
  let _contentSignature = null;
  let _hasUnseenChanges = false;
  let _lastBusy = false;
  let _turnEndTimer = 0;
  let _resize = null;
  let _suppressClick = false;
  let _patching = false;
  let _composing = null;
  let _drawAfterComposing = false;
  let _importing = 0;
  let _layoutFrame = 0;
  let _playFrame = 0;
  let _filmSelect = null;
  let _bigScreenMuted = false;
  /** The shot being watched on its own card: its key, its player, where it ends. */
  let _solo = null;

  const _nodes = new Map();
  const _views = new Map();
  const _pickedVersion = new Map();
  /** What each film showed when a version of it was put together, to say how much changed since. */
  const _records = new Map();
  /** A picture's own shape, for a video made with ffmpeg alone, whose card does not say. */
  const _shapes = new Map();
  const _stillShown = new Map();
  const _jobs = new Map();
  /** Jobs that said something since the newest read was asked for. */
  const _jobsHeard = new Set();
  const _jobWaits = new Map();
  /** Videos being updated from here: their shots made first, then the film put together. */
  const _runs = new Map();
  /** Why each shot an update could not make was not made, by film and shot. */
  const _notMade = new Map();
  const _missedIn = (filmKey = _filmKey()) => _notMade.get(filmKey) || new Map();
  /** Words typed and not saved yet, by field. */
  const _drafts = new Map();
  const _fieldTargets = new WeakMap();
  const _promptSaves = new Map();
  /** Words being saved, and those that could not be, by field. The second stay as they were typed, and
   *  are saved again once the work can be read. */
  const _savingWords = new Map();
  const _unsavedWords = new Map();
  let _wordTries = 0;
  /** What the engine keeps of a new shot's words. */
  const MAX_WORDS = 20000;
  /** Answers about the words themselves, which stay the same however often they are sent. */
  const WORDS_REFUSED = new Set(['invalid', 'unreadable', 'page_scene', 'too_short', 'too_long']);
  /** The order and the places last known to be stored, for a film or a production that shows others
   *  while they are saved. */
  const _stored = new WeakMap();
  let _layoutTurn = 0;
  /** Where a shot is being added, and actions that wait for their answer. */
  const _adding = new Set();
  const _pressed = new Set();
  let _usesTurn = Promise.resolve();
  /** Changes to finished shots that wait for the next update, by conversation (cleanPending). */
  const _pendingByCid = new Map();
  /** Services, prices and voices, each asked once until what it depends on changes. */
  const _answers = new Map();
  const _asking = new Set();
  const _lastOptions = new Map();
  let _servicesRevision = 0;
  const _making = new Set();
  const _askingAgent = new Set();
  let _filmVisit = 0;
  const _reviews = new Map();
  const _reviewRoutes = new Map();
  const _reviewShown = new Map();
  /** Bumped when words go back to how a shot was made, so their field shows it. */
  let _fieldRevision = 0;
  /** A length being stepped to, saved once the user stops. */
  let _step = null;
  /** Dropdowns in the note and the bar, by the element they are mounted on. */
  const _selects = new Map();

  const _el = (id) => document.getElementById(id);
  const _panel = () => _el('video-canvas-panel');
  const _stage = () => _el('video-canvas-stage');
  const _viewport = () => _el('video-canvas-viewport');
  const _world = () => _el('video-canvas-world');
  const _noteEl = () => _el('video-canvas-note');
  const _isOpen = () => { const panel = _panel(); return !!panel && !panel.hidden; };
  const _target = () => ({ cid: _cid, dir: _dir, lifetime: _lifetime });
  const _acceptsTarget = (target) => !!target && target.cid === _cid && target.dir === _dir && target.lifetime === _lifetime;
  const _production = () => ((_data && _data.productions) || []).find((item) => item.dir === _dir) || null;
  const _video = () => ((_production() || {}).videos || []).find((item) => item.key === _videoKey) || null;
  const _items = () => VM.filmShots(_production(), _video());
  const _spares = () => VM.spareShots(_production(), _video());
  const _itemOf = (key) => _items().find((item) => item.key === key) || _spares().find((item) => item.key === key) || null;
  const _filmKey = (target = _target(), video = _videoKey) => `${target.cid}|${target.dir}|${video}`;
  const _run = () => _runs.get(_filmKey()) || null;
  const _readOnly = () => !!(_data && _data.busy);
  /** Nothing on the film changes while it is being made: the Agent, an update or a render has it. */
  function _locked() {
    const job = _videoJob(_video());
    return _readOnly() || !!_run() || !!(_video() && _video().boardUnavailable)
      || !!(job && job.status === 'running' && job.phase !== 'package');
  }

  function _failed(what, err) {
    _log.warn(what, { error_type: err && err.name ? String(err.name) : typeof err });
  }

  function _warn(text, timeoutMs = 6000) {
    uiToast(text, { variant: 'warning', timeoutMs });
  }

  const _icon = (name, cls) => uiIconHtml(name, cls || 'ui-icon');
  const _h = (value) => escapeHtml(String(value ?? ''));
  const _tr = (key, args) => t(`video_canvas.${key}`, args);
  const _number = (value) => new Intl.NumberFormat(getLang()).format(value);
  const _seconds = (value) => _tr('seconds', { seconds: VM.formatSeconds(value) });

  function _mediaUrl(absPath) {
    return absPath ? _chatMediaLocalUrl(absPath) : '';
  }

  // ── What is on the canvas ────────────────────────────────────────────

  /** A piece of footage, a shot's results or the product, by its key. */
  function _cardOf(key) {
    const production = _production();
    if (!production) return null;
    if (key === VM.PRODUCT_CARD_KEY) return VM.showsProduct(production) ? production.product : null;
    return [...production.assets, ...production.shots, ...(production.drafts || []), ...production.videos].find((card) => card.key === key) || null;
  }

  /** The column of footage: the product first, then the pictures and clips. */
  function _footage() {
    const production = _production();
    if (!production) return [];
    return [...(VM.showsProduct(production) ? [production.product] : []), ...VM.footageOf(production, _video())];
  }

  /** The result a still's card shows: the newest, or the one the user turned to. */
  function _stillOf(card) {
    return card.results.find((take) => take.asset_id === _stillShown.get(`${_dir}|${card.key}`)) || card.results[card.results.length - 1];
  }

  const _assetIdOf = (card) => (card.results ? _stillOf(card).asset_id : card.id);
  const _mediaOf = (card) => (card.results ? _stillOf(card) : card);
  const _inputOf = (card) => ({ key: card.key, asset_id: _assetIdOf(card), kind: _mediaOf(card).kind, label: card.label });

  const _isChanged = (scene) => _video().current === false && (_changes.count === null || _changes.ids.has(scene.id));

  /** A frame of the last version has a shot's words and graphics, but only until the shot changes. */
  const _showsFrame = (scene) => !!scene.frame_path && (!_isChanged(scene) || !scene.media_path);

  /** The user took out the picture this shot shows, and VideoStudio has yet to make it without. */
  const _pictureOut = (item) => item.kind === 'scene' && !!item.scene.source && ((_remakeOf(item) || {}).removed || []).includes(item.scene.source);
  /** The file of a shot's picture is gone. A frame of the last version can still show it. */
  const _isMissing = (item) => item.kind === 'scene' && !!item.scene.media_missing && !_pictureOut(item);

  /** A clip's picture is from its middle: many open on a blank frame. */
  const _clipPicture = (path, kind, from, seconds) => ({ path, kind, from: kind === 'video' ? from + Math.max(0, seconds || 0) / 2 : 0 });

  /** What a film shows as a shot's picture: a frame of the last version while that holds, a shot
   *  taken out of it too, and from then on its own clip, with its words over it. */
  function _pictureOf(item) {
    if (item.kind === 'removed') {
      const { frame_path: frame, media_path: path, media_kind: kind, from_sec: from, duration_sec: seconds } = item.removed;
      if (frame) return { path: frame, kind: 'image' };
      return path ? _clipPicture(path, kind, from, seconds) : null;
    }
    if (item.kind === 'shot') {
      const take = _stillOf(item.card);
      return _clipPicture(take.media_path, take.kind, 0, take.params && take.params.duration);
    }
    if (VM.isPaper(item) || _pictureOut(item)) return null;
    const { scene } = item;
    if (_showsFrame(scene)) return { path: scene.frame_path, kind: 'image' };
    return {
      ..._clipPicture(scene.media_path, scene.media_kind, scene.trim ? scene.trim.start : 0, scene.duration_sec),
      words: (scene.texts || []).map((text) => text.value.trim()).filter(Boolean).slice(0, 2),
    };
  }

  /** What a shot plays on its own, as its picture has it: its part of the last version, with its
   *  words, graphics and sound, until the shot changes, and its own clip from then on. A still, and
   *  a changed shot the page draws, have nothing to play before the next update. */
  function _clipOf(item) {
    if (_pictureOut(item)) return null;
    if (item.kind === 'removed') {
      const { media_path: path, media_kind: kind, from_sec: from, duration_sec: seconds } = item.removed;
      return kind === 'video' ? { path, from, to: from + seconds } : null;
    }
    if (item.kind !== 'scene') {
      const picture = _pictureOf(item);
      return picture && picture.kind === 'video' ? { path: picture.path, from: 0, to: Infinity } : null;
    }
    const { scene } = item;
    const { versions } = _video();
    const version = versions[versions.length - 1];
    const part = _isChanged(scene) ? null : VM.partOf(_recordOf(_video(), version), scene.id);
    if (part) return { path: version.media_path, ...part, film: true };
    const from = scene.trim ? scene.trim.start : 0;
    return scene.media_kind === 'video' ? { path: scene.media_path, from, to: from + scene.duration_sec } : null;
  }

  /** What the storyboard says happens in a shot. One nobody described has its id there, which says nothing. */
  function _actionOf(item) {
    const said = (item.scene && item.scene.design && item.scene.design.action) || (item.plan && item.plan.action) || '';
    return said === item.id ? '' : said;
  }

  function _titleOf(item) {
    if (item.kind === 'draft') return _tr(item.draft.kind === 'image' ? 'new_shot.title_image' : 'new_shot.title');
    if (item.kind === 'shot') return item.card.label;
    if (item.kind === 'removed') return item.removed.words || (_cardOf(item.removed.source) || {}).label || '';
    const design = (item.scene && item.scene.design) || {};
    const made = VM.takeOf(_production(), item);
    return (item.plan && item.plan.purpose) || design.purpose
      || ((item.scene && item.scene.texts) || []).map((text) => text.value.trim()).find(Boolean)
      || (made && made.card.label) || _actionOf(item) || (item.scene && item.scene.narration) || '';
  }

  /** Where a shot stands in the film, from 1. A shot beside the film has no place in it. */
  const _positionOf = (key) => _items().findIndex((item) => item.key === key) + 1;

  function _nameOf(item) {
    const position = _positionOf(item.key);
    return [position ? _tr('kind.shot', { n: position }) : _tr('spare'), _titleOf(item)].filter(Boolean).join(' · ');
  }

  function _version() {
    const video = _video();
    return video ? VM.versionToShow(video.versions, _pickedVersion.get(_filmKey())) : null;
  }

  function _versionName(version) {
    const number = /^v(\d+)$/.exec(version.id);
    return number ? _tr('version_n', { n: number[1] }) : version.id;
  }

  const _recordOf = (video, version) => (video && version ? _records.get(`${_filmKey(_target(), video.key)}|${version.id}`) || null : null);

  function _filmRatio() {
    const video = _video();
    if (video && video.width > 0 && video.height > 0) return video.width / video.height;
    const aspect = /^(\d+):(\d+)$/.exec((video && video.board && video.board.aspect) || '');
    if (aspect) return Number(aspect[1]) / Number(aspect[2]);
    const version = _version();
    return (version && _shapes.get(version.media_path)) || 16 / 9;
  }

  /** What changed in the film since its last version, and which shots it touched. */
  function _readChanges() {
    const video = _video();
    if (!video) return { any: false, count: 0, ids: new Set() };
    const record = _recordOf(video, video.versions[video.versions.length - 1]);
    return {
      ...VM.filmChanges(video, record, _waiting().length),
      ids: new Set(record ? VM.changedScenes(record, video).map((change) => change.id) : []),
    };
  }

  // ── Changes that wait for the update ─────────────────────────────────

  const _pendingStore = (cid) => `video_canvas_pending:${JSON.stringify([typeof currentUserId === 'string' ? currentUserId : '', cid])}`;

  /** A finished shot's changes are kept until its update, a restart included: they can hold a
   *  whole prompt the user wrote. */
  function _pendingMap(cid = _cid) {
    let map = _pendingByCid.get(cid);
    if (map) return map;
    let saved = [];
    try { saved = Object.entries(JSON.parse(localStorage.getItem(_pendingStore(cid)) || '{}')); } catch (_) { /* unreadable: nothing waits */ }
    map = new Map(saved);
    _pendingByCid.set(cid, map);
    return map;
  }

  function _savePending(cid = _cid) {
    const map = _pendingMap(cid);
    try {
      if (map.size) localStorage.setItem(_pendingStore(cid), JSON.stringify(Object.fromEntries(map)));
      else localStorage.removeItem(_pendingStore(cid));
    } catch (_) { /* kept in memory for this session */ }
  }

  const _pendingKey = (take, dir = _dir) => `${dir}|${take.asset_id}`;
  const _pendingOf = (take) => _pendingMap().get(_pendingKey(take)) || null;

  /** Note what the user changed about a finished shot. Put back as it was, nothing waits. */
  function _change(take, fields) {
    if (_locked()) return;
    const map = _pendingMap();
    const key = _pendingKey(take);
    const options = _lastOptions.get(`${_dir}|${take.asset_id}`);
    const next = VM.cleanPending(_production(), take, { ...(map.get(key) || {}), ...fields }, options && options.current);
    if (next) map.set(key, next);
    else map.delete(key);
    _savePending();
    _render();
  }

  function _forgetChange(take) {
    _pendingMap().delete(_pendingKey(take));
    _drafts.delete(`prompt:${_cid}|${_dir}|${take.asset_id}`);
    _fieldRevision += 1;
    _savePending();
    _render();
  }

  /** A shot of the film with no request to make it from: VideoStudio makes it again once its words
   *  or footage change. One it has yet to make is not made again. */
  function _isRemade(item) {
    if (item.kind !== 'scene' || VM.isPlannedOnly(item)) return false;
    const made = VM.takeOf(_production(), item);
    return !made || !made.take.redoable;
  }

  const _remakeKey = (item, dir = _dir, video = (_video() || {}).id) => `${dir}|scene:${video}:${item.id}`;
  const _remakeOf = (item) => (_isRemade(item) && !_shotLocked(item) ? _pendingMap().get(_remakeKey(item)) || null : null);

  /** Note what the user changed about such a shot. Put back as it was, nothing waits. */
  function _changeRemake(item, fields) {
    if (_locked() || !_isRemade(item)) return;
    const map = _pendingMap();
    const key = _remakeKey(item);
    const { asked: _asked, ...before } = map.get(key) || {};
    const next = VM.cleanRemake(_production(), _video(), item, { ...before, ...fields });
    if (next) map.set(key, next);
    else map.delete(key);
    _savePending();
    _render();
  }

  /** VideoStudio was asked for these shots. They wait until the film has a version made since. */
  function _asked(target, video, told) {
    const map = _pendingMap(target.cid);
    for (const { item, remake } of told) {
      const key = remake && _remakeKey(item, target.dir, video.id);
      if (key && map.has(key)) map.set(key, { ...map.get(key), asked: _lastVersion(video) });
    }
    _savePending(target.cid);
  }

  const _lastVersion = (video) => (video.versions[video.versions.length - 1] || {}).id || '';

  function _forgetMade(productions) {
    const map = _pendingMap();
    let made = false;
    for (const production of productions) {
      for (const video of production.videos) {
        for (const scene of video.scenes || []) {
          const key = _remakeKey(scene, production.dir, video.id);
          const { asked } = map.get(key) || {};
          if (asked !== undefined && asked !== _lastVersion(video)) made = map.delete(key);
        }
      }
    }
    if (made) _savePending();
  }

  /** What waits on a shot. Locked since, the shot stays as it is and nothing is made. */
  const _pendingFor = (item, made) => (_shotLocked(item) ? null : made && made.take.redoable ? _pendingOf(made.take) : _remakeOf(item));

  /** The film's shots to make at the next update: changed ones and new ones, each once. */
  function _waiting() {
    const production = _production();
    const seen = new Set();
    return _items().flatMap((item) => {
      if (item.kind === 'draft') return [{ item, draft: item.draft }];
      const made = VM.takeOf(production, item);
      const pending = _pendingFor(item, made);
      if (pending && _isRemade(item)) return [{ item, remake: pending }];
      if (!pending || seen.has(made.take.asset_id)) return [];
      seen.add(made.take.asset_id);
      return [{ item, card: made.card, take: made.take, pending }];
    });
  }

  /** A shot of the film left to VideoStudio. A new one already sent to a model is collected instead. */
  function _byAgent({ draft, remake }) {
    if (remake) return true;
    if (!draft || !VM.leftToAgent(draft)) return false;
    const quote = _priceOf({ draft });
    return !(quote && quote.ok !== false && quote.resume);
  }

  // ── Services and prices ──────────────────────────────────────────────

  const _answerKey = (channel, payload, about = '') => JSON.stringify([_servicesRevision, _dir, channel, payload, about]);

  /** An answer from main, asked for if it is not known. The note and the bar redraw when it comes. */
  function _ask(channel, payload, about) {
    const key = _answerKey(channel, payload, about);
    const known = _answers.get(key);
    if ((!known || known.stale) && !_readOnly() && !_asking.has(key)) void _fetch(key, channel, payload);
    return known ? known.value : null;
  }

  async function _fetch(key, channel, payload) {
    const target = _target();
    const revision = _servicesRevision;
    _asking.add(key);
    try {
      const value = await global.orkas.invoke(channel, { ...payload, cid: target.cid, dir: target.dir }).catch(() => null)
        || { ok: false, code: 'failed' };
      if (!_acceptsTarget(target) || revision !== _servicesRevision) return null;
      _answers.set(key, { value });
      return value;
    } finally {
      _asking.delete(key);
      if (_acceptsTarget(target) && _isOpen()) {
        _drawNote();
        _drawNext();
        // A new shot runs as long as its model makes it.
        if (channel === 'videoCanvas.draftOptions') _drawFilm();
      }
    }
  }

  function _forgetAnswers(channels) {
    for (const key of _answers.keys()) if (!channels || channels.includes(JSON.parse(key)[2])) _answers.delete(key);
  }

  const PRICES = ['videoCanvas.quoteRedo', 'videoCanvas.quoteDraft'];

  /** The services a take can be made again on, as changed. What was known last stays on screen
   *  while a change is asked about. */
  function _optionsOf(take, pending) {
    const inputs = VM.pendingInputs(pending);
    const { length: _length, ...rest } = pending || {};
    const settings = VM.pendingSettings(rest);
    const options = _ask('videoCanvas.redoOptions', { asset: take.asset_id, ...(inputs ? { inputs } : {}), ...(settings ? { settings } : {}) });
    const shown = `${_dir}|${take.asset_id}`;
    if (options && options.ok) _lastOptions.set(shown, options);
    return { current: options && options.ok ? options : null, shown: _lastOptions.get(shown) || null, failed: !!options && !options.ok };
  }

  function _draftAbout(draft) {
    return JSON.stringify([draft.kind, draft.method, draft.inputs.map((input) => input.asset_id), draft.choice || '', draft.ratio || '', draft.duration || 0, draft.resolution || '', draft.audio ?? null]);
  }

  function _draftOptionsOf(draft) {
    const options = _ask('videoCanvas.draftOptions', { id: draft.id }, _draftAbout(draft));
    const shown = `${_dir}|${draft.key}`;
    if (options && options.ok) _lastOptions.set(shown, options);
    return { current: options && options.ok ? options : null, shown: _lastOptions.get(shown) || null, failed: !!options && !options.ok };
  }

  const _choiceIn = (options, picked) => {
    const choices = (options && options.choices) || [];
    return choices.find((choice) => choice.id === picked) || choices.find((choice) => choice.id === options.current) || null;
  };

  /** What making a take again sends, or null until the lengths its service makes are known. */
  function _redoAsk(take, pending) {
    let durations = [];
    if (pending && pending.length) {
      const options = _optionsOf(take, pending);
      if (!options.current && !options.failed) return null;
      durations = (_choiceIn(options.current, pending.choice) || {}).durations;
    }
    const inputs = VM.pendingInputs(pending);
    const settings = VM.pendingSettings(pending, durations);
    return { asset: take.asset_id, choice: (pending && pending.choice) || '', ...(inputs ? { inputs } : {}), ...(settings ? { settings } : {}) };
  }

  /** What making a shot costs, or null while it is asked. */
  function _priceOf({ take, pending, draft, remake }) {
    if (remake) return null;
    if (draft) return _ask('videoCanvas.quoteDraft', { id: draft.id }, _draftAbout(draft));
    const ask = _redoAsk(take, pending);
    return ask && _ask('videoCanvas.quoteRedo', ask);
  }

  async function _freshPriceOf(entry) {
    const { take, pending, draft, remake } = entry;
    if (remake) return null;
    if (draft) return _fetch(_answerKey('videoCanvas.quoteDraft', { id: draft.id }, _draftAbout(draft)), 'videoCanvas.quoteDraft', { id: draft.id });
    const ask = _redoAsk(take, pending);
    return ask ? _fetch(_answerKey('videoCanvas.quoteRedo', ask), 'videoCanvas.quoteRedo', ask) : null;
  }

  const _choiceShort = (choice) => (choice.automatic ? _tr('take.model_auto')
    : getLang().startsWith('zh') ? choice.nameZh || choice.name : choice.name);
  const _choiceLabel = (choice) => _choiceShort(choice);

  function _unavailableText(reason) {
    if (!reason) return '';
    if (reason.code === 'images' || reason.code === 'videos') {
      return reason.max > 0 ? _tr(`take.unavailable.${reason.code}`, { max: reason.max }) : _tr(`take.unavailable.no_${reason.code}`);
    }
    if (['frames', 'last_frame', 'frames_with_references', 'frames_inputs'].includes(reason.code)) return _tr(`take.unavailable.${reason.code}`);
    return _tr('take.unavailable.other');
  }

  /** Orkas Auto comes first; the Server picks the model for each call. */
  function _modelOptions(choices, choiceId) {
    return [...choices.filter((choice) => choice.automatic), ...choices.filter((choice) => !choice.automatic)].map((choice) => ({
      value: choice.id,
      label: _choiceLabel(choice),
      hint: _unavailableText(choice.unavailable),
      disabled: !!choice.unavailable && choice.id !== choiceId,
    }));
  }

  // ── Composer ─────────────────────────────────────────────────────────

  function _prefillComposer(spec) {
    const input = _el('chat-input');
    if (!input) return;
    const names = ((_production() && _production().videos) || []).map((video) => video.label).filter(Boolean);
    const merged = VM.mergeComposerInstruction({
      current: composerText(input),
      full: spec.full,
      short: spec.short,
      production: spec.production,
      otherProductions: names.filter((name) => name !== spec.production),
      lines: spec.lines,
    });
    composerSetText(input, merged.value);
    composerNotify(input);
    input.focus();
    composerSetSelection(input, merged.selectionStart, merged.selectionStart);
  }

  /** Another version is the user's ask in the composer, with the canvas's footage and shots
   *  listed under it, one per line, to delete what should not be used (decided 2026-11-11). */
  function _askAnotherVersion(video) {
    const materials = VM.versionMaterials(_production());
    _prefillComposer({
      full: _tr('another_version_text', { name: video.label }),
      production: video.label,
      lines: materials.length
        ? [_tr('another_version_uses'), ...materials.map((item) => _tr(`another_version_${item.kind}`, { name: item.name }))]
        : [],
    });
  }

  function _sayAboutCard(card) {
    const label = card.label || '';
    const kind = card.key === VM.PRODUCT_CARD_KEY ? 'product' : card.results ? 'shot' : card.versions ? 'video' : 'asset';
    _prefillComposer({ full: _tr(`say.${kind}`, { name: label }), ...(kind === 'video' ? { production: label } : {}) });
  }

  function _sayAboutItem(item) {
    if (item.kind === 'shot') return _sayAboutCard(item.card);
    // The picked shot is named by its chip over the composer, which goes with the message.
    _pickOnly(item.key);
    _render();
    _el('chat-input')?.focus();
    return undefined;
  }

  function _pickOnly(key) {
    _picked.clear();
    if (key) _picked.add(key);
  }

  /** The film's own shots the user picked, in film order. A new shot is not in the work yet, so a
   *  message cannot be about it. */
  function _pickedShots() {
    return _items().flatMap((item, index) => (_picked.has(item.key) && item.kind !== 'draft' ? [{ item, n: index + 1 }] : []));
  }

  /** The shots the next message is about, over the composer it is typed in. */
  function _drawSay() {
    const host = _el('chat-shot-refs');
    if (!host) return;
    const shots = _isOpen() ? _pickedShots() : [];
    const label = shots.length > 1 ? _tr('scene_count', { n: shots.length }) : shots.length ? _nameOf(shots[0].item) : '';
    const pictures = shots.slice(0, 3).map(({ item }) => _pictureOf(item)).filter(Boolean);
    const signature = JSON.stringify([label, pictures, getLang()]);
    if (host.dataset.signature === signature) return;
    host.dataset.signature = signature;
    host.hidden = !shots.length;
    host.innerHTML = shots.length
      ? `<span class="chat-shot-refs-pictures">${pictures.map((picture) => _mediaHtml(picture, '')).join('')}</span>
        <span class="chat-shot-refs-label">${_h(label)}</span>
        <button data-action-tooltip type="button" class="video-canvas-icon-btn" aria-label="${_h(t('common.remove'))}">${_icon('x')}</button>`
      : '';
    _startLazyMedia(host);
    if (typeof _updateChatInputReserve === 'function') _updateChatInputReserve();
  }

  /** What the message being written is about, to go under its words, or ''. */
  function subjectOf(cid) {
    const video = _video();
    const shots = cid === _cid && _isOpen() && video ? _pickedShots() : [];
    if (!shots.length) return '';
    const names = shots.map(({ item, n }) => _tr('say.shot_item', { n, id: item.id }));
    return _tr('say.shots', { name: video.label, shots: new Intl.ListFormat(getLang(), { type: 'conjunction' }).format(names) });
  }

  /** The message went, and what it was about with it. */
  function clearSubject(cid) {
    if (subjectOf(cid)) _closeNote();
  }

  // ── Drawing: parts ───────────────────────────────────────────────────

  function _mediaHtml(picture, label) {
    if (!picture || !picture.path) return `<span class="video-canvas-media-empty">${_icon('film')}</span>`;
    const from = picture.from > 0 ? `#t=${picture.from}` : '';
    const src = _h(_mediaUrl(picture.path) + from);
    return picture.kind === 'video'
      ? `<video class="video-canvas-media-el" data-lazy-src="${src}" muted playsinline preload="metadata" aria-label="${_h(label)}"></video>`
      : `<img class="video-canvas-media-el" data-lazy-src="${src}" alt="${_h(label)}" draggable="false">`;
  }

  const _lazyMedia = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries, observer) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        entry.target.src = entry.target.dataset.lazySrc;
      }
    }, { root: null })
    : null;

  /** Media loads when its card comes into view: a production can hold dozens of clips, and
   *  each one mounted costs a decoder. */
  function _startLazyMedia(root) {
    root.querySelectorAll('[data-lazy-src]').forEach((media) => {
      if (_lazyMedia) _lazyMedia.observe(media);
      else media.src = media.dataset.lazySrc;
    });
  }

  /** Replace a part only if what it shows changed, so a refresh does not reload a picture or take
   *  the caret out of a field. Parts are laid out in the order they are first drawn. */
  function _patch(host, part, signature, html, after) {
    let node = host.querySelector(`:scope > [data-part="${part}"]`);
    if (!node) {
      node = document.createElement(host.tagName === 'BUTTON' ? 'span' : 'div');
      node.dataset.part = part;
      host.appendChild(node);
    }
    if (node.dataset.signature === signature) return;
    // Keeping the active field mounted lets the input method replace its provisional text.
    if (_composing && node.contains(_composing)) {
      _drawAfterComposing = true;
      return;
    }
    node.dataset.signature = signature;
    const active = document.activeElement;
    const held = active && node.contains(active) ? active : null;
    const again = held && (held.dataset.draftKey ? `[data-draft-key="${CSS.escape(held.dataset.draftKey)}"]`
      : held.dataset.focus ? `[data-focus="${CSS.escape(held.dataset.focus)}"]`
      : held.dataset.action ? `[data-action="${held.dataset.action}"]` : '');
    const selection = held && held.dataset.draftKey && typeof held.selectionStart === 'number' ? [held.selectionStart, held.selectionEnd] : null;
    _patching = true;
    _closeSelects(node);
    node.innerHTML = html;
    _patching = false;
    node.querySelectorAll('[data-draft-key]').forEach((field) => {
      _fieldTargets.set(field, _target());
      if (_unsavedWords.has(field.dataset.draftKey)) _unsavedWords.get(field.dataset.draftKey).field = field;
      if (_drafts.has(field.dataset.draftKey)) field.value = _drafts.get(field.dataset.draftKey).value;
    });
    const next = again && node.querySelector(again);
    if (next) {
      next.focus({ preventScroll: true });
      if (selection) next.setSelectionRange(selection[0], selection[1]);
    }
    _startLazyMedia(node);
    if (after && html) after(node);
  }

  /** A dropdown inside a patched part. It stays mounted, and open, while its choices redraw. */
  function _mountSelect(node, name, spec) {
    const host = node.querySelector(`[data-select="${name}"]`);
    if (!host) return;
    let api = _selects.get(host);
    const signature = JSON.stringify([spec.options, spec.value]);
    if (!api) {
      // It shows a pick at once. Once that is answered it shows what there is, picked or not.
      const onChange = async (value) => {
        try {
          await spec.onChange(value);
        } finally {
          host.dataset.options = '';
          _render();
        }
      };
      api = _aiSelectMount(host, { minWidth: 240, ...spec, onChange });
      _selects.set(host, api);
    } else if (host.dataset.options !== signature) api.setOptions(spec.options, { value: spec.value });
    host.dataset.options = signature;
    const trigger = host.querySelector('.ai-select-trigger');
    if (trigger) trigger.disabled = !!spec.disabled;
  }

  /** An open menu lives on <body>, so removing its dropdown would leave it behind. */
  function _closeSelects(root) {
    for (const [host, api] of _selects) {
      if (root && !root.contains(host)) continue;
      try { api.close(); } catch (_) { /* already gone */ }
      if (root || !host.isConnected) _selects.delete(host);
    }
  }

  const _iconButton = (action, icon, label, attrs = '') => `<button data-action-tooltip type="button" class="video-canvas-icon-btn" data-action="${action}" aria-label="${_h(label)}" ${attrs}>${_icon(icon)}</button>`;
  const _button = (action, label, { primary = false, disabled = false, attrs = '' } = {}) => `<button type="button" class="btn btn-sm${primary ? ' btn-primary' : ''}" data-action="${action}" ${attrs} ${disabled ? 'disabled' : ''}>${_h(label)}</button>`;

  /** A piece of the board. It takes its first place without gliding there. */
  function _node(key, className, tag = 'div') {
    let node = _nodes.get(key);
    if (!node) {
      node = document.createElement(tag);
      node.className = `${className} is-new`;
      node.dataset.key = key;
      _nodes.set(key, node);
      _world().appendChild(node);
      requestAnimationFrame(() => requestAnimationFrame(() => node.classList.remove('is-new')));
    }
    node._live = true;
    return node;
  }

  function _put(node, at) {
    if (!node.classList.contains('is-dragging') && !node.classList.contains('is-moving')) node.style.transform = `translate(${at.x}px, ${at.y}px)`;
  }

  // ── Jobs ─────────────────────────────────────────────────────────────

  const _jobOf = (job) => _jobs.get(VM.jobKey({ dir: _dir, ...job })) || null;
  const _videoJob = (video) => (video ? _jobOf({ video_id: video.id, kind: 'render' }) : null);

  /** The making of this shot, under way or failed. */
  function _shotJob(item) {
    if (item.kind === 'draft') return _jobOf({ kind: 'new_shot', shot: item.key });
    const made = item.kind === 'shot' ? { card: item.card } : VM.takeOf(_production(), item);
    return made ? _jobOf({ kind: 'redo', shot: made.card.key }) : null;
  }

  // ── Drawing: the board ───────────────────────────────────────────────

  function _measure() {
    const viewport = _viewport();
    const items = _items();
    _layout = VM.filmLayout({
      width: viewport.clientWidth,
      height: viewport.clientHeight,
      ratio: _filmRatio(),
      shots: items.length,
      spare: _spares().length,
      footage: _footage().length,
      monitor: !!_version(),
      expanded: _allFootage,
    });
    return items;
  }

  function _drawFilm() {
    const world = _world();
    if (!world || !_viewport().clientWidth) return;
    for (const node of _nodes.values()) node._live = false;
    const video = _video();
    const items = _measure();
    if (video) {
      _drawHeading(video, items);
      _drawScreen();
      items.forEach((item, index) => _drawShot(item, index + 1, _layout.slot(index)));
    }
    _spares().forEach((item, index) => _drawShot(item, 0, _layout.spareAt(index)));
    if (_production()) _drawFootage();
    for (const [key, node] of _nodes) {
      if (node._live) continue;
      node.querySelector('video')?.pause();
      node.remove();
      _nodes.delete(key);
    }
  }

  function _drawHeading(video, items) {
    const heading = _node('heading', 'video-canvas-heading');
    heading.style.width = `${_layout.area.width}px`;
    const version = _version();
    const seconds = items.reduce((sum, item) => sum + VM.shotSeconds(item, video), 0) || video.duration_sec;
    const count = items.length ? _tr('scene_count', { n: items.length }) : '';
    const about = [version && count, seconds ? _seconds(seconds) : ''].filter(Boolean).join(' · ');
    const adds = !!video.id && !_locked() && (video.scenes.length > 0 || !!video.board);
    _patch(heading, 'version', JSON.stringify([version, count, about, getLang()]), version
      ? `<button type="button" class="video-canvas-heading-btn" data-action="versions" aria-haspopup="menu" aria-label="${_h(_tr('version'))}"><b>${_h(_versionName(version))}</b>${_icon('chevron-down')}<span>${_h(about)}</span></button>`
      : `<span class="video-canvas-heading-text"><b>${_h(count || _tr('scenes'))}</b><span>${_h(about)}</span></span>`);
    const adding = _adding.has(`${_cid}|${_dir}`);
    _patch(heading, 'add', JSON.stringify([adds, adding, getLang()]), adds
      ? `<button type="button" class="video-canvas-heading-btn" data-action="shot-add" aria-label="${_h(_tr('add_shot'))}" ${adding ? 'disabled aria-busy="true"' : ''}>${_icon(adding ? 'loader' : 'plus', adding ? 'ui-icon video-canvas-spin' : 'ui-icon')}<span>${_h(_tr('add_shot'))}</span></button>` : '');
  }

  function _shotPicHtml(item, picture) {
    if (picture) {
      const words = picture.words && picture.words.length
        ? `<span class="video-canvas-caption">${picture.words.map(_h).join('<br>')}</span>` : '';
      return _mediaHtml(picture, _titleOf(item)) + words;
    }
    const design = (item.scene && item.scene.design) || {};
    const text = item.kind === 'draft' ? item.draft.prompt : item.kind === 'removed' ? item.removed.words : _actionOf(item);
    const camera = item.kind === 'draft' ? '' : design.camera || (item.plan && item.plan.camera) || '';
    const words = item.scene && item.scene.texts.length ? item.scene.texts.map((entry) => entry.value.trim()).filter(Boolean).join(' / ') : (item.plan && item.plan.screen) || '';
    const said = (item.scene && item.scene.narration) || (item.plan && item.plan.line) || '';
    const uses = VM.shotUses(_production(), _video(), item, _remakeOf(item)).slice(0, 4).map((use) => _cardOf(use.key)).filter(Boolean);
    return `<span class="video-canvas-paper">
        <span class="video-canvas-paper-text">${_h(_isMissing(item) ? _tr('picture_missing') : text || words || said || (item.kind === 'removed' ? '' : _tr('shot_empty')))}</span>
        ${camera ? `<span class="video-canvas-paper-camera">${_h(camera)}</span>` : ''}
        <span class="video-canvas-paper-foot">${uses.map((card) => _mediaHtml({ path: _mediaOf(card).media_path, kind: _mediaOf(card).kind }, '')).join('')}${text && words ? `<span>${_h(words)}</span>` : ''}</span>
      </span>`;
  }

  /** A shot of the film, or one beside it. Its picture opens its note; the tick picks several. */
  function _drawShot(item, position, at) {
    const node = _node(item.key, 'video-canvas-card is-shot');
    const { size } = _layout;
    node.style.width = `${size.width}px`;
    node.style.setProperty('--shot-height', `${size.height}px`);
    if (!node.firstChild) node.innerHTML = `<button type="button" class="video-canvas-face" data-action="card" data-card="${_h(item.key)}"></button>`;
    const face = node.firstChild;
    const picture = _pictureOf(item);
    const made = VM.takeOf(_production(), item);
    const pending = _pendingFor(item, made);
    const job = _shotJob(item);
    const running = !!job && job.status === 'running';
    const failed = !running && ((job && job.status === 'failed') || _missedIn().has(item.key));
    const missing = _isMissing(item);
    const title = _titleOf(item);
    const seconds = _secondsOf(item);
    const lang = getLang();
    const changed = pending && [pending.choice && _choiceName(made.take, pending.choice), pending.resolution].filter(Boolean)[0];
    _patch(face, 'pic', JSON.stringify([picture || [missing, pending, item.draft, item.scene && [item.scene.design, item.scene.texts, item.scene.narration], item.plan], lang]), _shotPicHtml(item, picture));
    _patch(face, 'marks', JSON.stringify([position, !!pending, running, failed, changed, missing && !!picture, _isMoving(item), lang]),
      `${position ? `<span class="video-canvas-number${pending ? ' is-waiting' : ''}">${position}</span>` : ''}
       ${_isMoving(item) ? `<span class="video-canvas-mark is-running">${_icon('loader', 'ui-icon video-canvas-spin')}</span>`
        : running ? `<span class="video-canvas-mark is-running">${_icon('loader', 'ui-icon video-canvas-spin')}${_h(_tr('redoing'))}</span>`
        : failed ? `<span class="video-canvas-mark is-failed">${_h(_tr('not_made'))}</span>`
        : missing && picture ? `<span class="video-canvas-mark is-failed is-missing">${_h(_tr('picture_missing'))}</span>`
        : pending ? `<span class="video-canvas-mark">${_h(_tr('redo_waiting'))}</span>` : ''}
       ${changed && !running ? `<span class="video-canvas-mark is-setting">${_h(changed)}</span>` : ''}`);
    _patch(face, 'label', JSON.stringify([position, title, seconds, lang]),
      `<i>${position ? String(position).padStart(2, '0') : _h(_tr('spare'))}</i><b>${_h(title)}</b><em>${seconds ? _h(_seconds(seconds)) : ''}</em>`);
    const name = [position ? _tr('kind.shot', { n: position }) : _tr('spare'), title, seconds ? _seconds(seconds) : '', running ? _tr('redoing') : failed ? _tr('not_made') : missing ? _tr('picture_missing') : pending ? _tr('redo_waiting') : ''].filter(Boolean).join(', ');
    const picked = _picked.has(item.key) || _noteKey === item.key;
    face.setAttribute('aria-label', name);
    face.setAttribute('aria-pressed', String(picked));
    node.classList.toggle('is-paper', !picture);
    node.classList.toggle('is-selected', picked);
    node.classList.toggle('is-spare', !position);
    node.classList.toggle('is-moving', _isMoving(item));
    face.setAttribute('aria-busy', String(_isMoving(item)));
    // A new shot is not in the work yet, so there is nothing to say about it.
    const tick = position && item.kind !== 'draft' && !_locked();
    _patch(node, 'pick', JSON.stringify([tick, position, _picked.has(item.key), lang]), tick
      ? `<button type="button" class="video-canvas-pick" data-action="pick" data-card="${_h(item.key)}" aria-label="${_h(_tr('pick_shot', { n: position }))}" aria-pressed="${_picked.has(item.key)}">${_icon('check')}</button>` : '');
    _drawPlay(item, node);
    _put(node, at);
  }

  function _drawPlay(item, node) {
    const solo = _soloOf(item.key);
    const playing = !!solo && !solo.media.paused;
    const can = !!_clipOf(item);
    _patch(node, 'play', JSON.stringify([can, playing, _nameOf(item), getLang()]), can
      ? `<button type="button" class="video-canvas-play${playing ? ' is-playing' : ''}" data-action="shot-play" data-card="${_h(item.key)}" aria-label="${_h(`${_tr(playing ? 'player.pause' : 'player.play')} · ${_nameOf(item)}`)}">${_icon(playing ? 'pause' : 'play-triangle')}</button>` : '');
  }

  function _choiceName(take, choiceId) {
    const options = _lastOptions.get(`${_dir}|${take.asset_id}`);
    const choice = options && options.choices.find((item) => item.id === choiceId);
    return choice ? _choiceShort(choice) : '';
  }

  function _drawFootage() {
    const cards = _footage();
    const lang = getLang();
    const { shown } = _layout;
    if (cards.length || !_locked()) {
      const heading = _node('footage', 'video-canvas-heading is-footage');
      _put(heading, _layout.footageAt(0));
      _patch(heading, 'text', lang, `<span class="video-canvas-heading-text"><span>${_h(_tr('board.materials'))}</span></span>`);
    }
    cards.slice(0, shown).forEach((card, index) => {
      const product = card.key === VM.PRODUCT_CARD_KEY;
      const media = product ? null : _mediaOf(card);
      const node = _node(card.key, 'video-canvas-card is-footage');
      if (!node.firstChild) node.innerHTML = `<button data-action-tooltip type="button" class="video-canvas-face" data-action="card" data-card="${_h(card.key)}"></button>`;
      const face = node.firstChild;
      _patch(face, 'pic', JSON.stringify([media && media.media_path, card.label, lang]), product
        ? `<span class="video-canvas-product"><span>${_icon('box')}<span>${_h(_tr('product'))}</span></span><b>${_h(card.label)}</b></span>`
        : `${_mediaHtml({ path: media.media_path, kind: media.kind }, '')}<span class="video-canvas-tag">${media.kind === 'video' ? _icon('film') : ''}${_h(card.label)}</span>`);
      face.setAttribute('aria-label', product || _locked() ? `${product ? `${_tr('product')} · ` : ''}${card.label}` : `${card.label} · ${_tr('drag_hint')}`);
      face.setAttribute('aria-pressed', String(_noteKey === card.key));
      node.classList.toggle('is-selected', _noteKey === card.key);
      _put(node, _layout.footageAt(index));
    });
    let index = shown;
    const more = cards.length - shown;
    if (more > 0) {
      const node = _node('footage-more', 'video-canvas-card is-footage');
      _patch(node, 'tile', JSON.stringify([more, lang]), `<button type="button" class="video-canvas-tile" data-action="footage-more">${_h(_tr('more_count', { n: more }))}</button>`);
      _put(node, _layout.footageAt(index));
      index += 1;
    }
    if (_locked()) return;
    const add = _node('footage-add', 'video-canvas-card is-footage');
    _patch(add, 'tile', JSON.stringify([_importing > 0, lang]), `<button type="button" class="video-canvas-tile" data-action="upload" aria-label="${_h(_tr(_importing ? 'importing' : 'upload_footage'))}" ${_importing ? 'disabled' : ''}>${_icon(_importing ? 'loader' : 'plus', _importing ? 'ui-icon video-canvas-spin' : 'ui-icon')}<span>${_h(_tr(_importing ? 'importing' : 'upload_footage'))}</span></button>`);
    _put(add, _layout.footageAt(index));
  }

  // ── The film's screen ────────────────────────────────────────────────

  const _film = () => _nodes.get('screen')?.querySelector('video') || null;

  function _clock(seconds) {
    const whole = Math.max(0, Math.floor(seconds || 0));
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
  }

  function _drawScreen() {
    const version = _version();
    if (!version) return;
    const node = _node('screen', 'video-canvas-screen');
    if (!node.firstChild) {
      node.innerHTML = `<video playsinline preload="metadata" disablepictureinpicture disableremoteplayback></video>
        <span class="video-canvas-screen-note"></span>
        <div class="video-canvas-controls">
          <button type="button" data-action="film-play"></button><time></time>
          <div class="video-canvas-seek" role="slider" tabindex="0" aria-valuemin="0"></div>
          <button type="button" data-action="film-mute"></button>
          <button type="button" data-action="film-open"></button>
        </div>`;
      const film = node.querySelector('video');
      film.addEventListener('loadedmetadata', () => {
        const path = film.dataset.path;
        if (film.videoWidth && !_shapes.has(path)) {
          _shapes.set(path, film.videoWidth / film.videoHeight);
          if (!(_video() && _video().width)) _render();
        }
        _tick();
      });
      for (const name of ['play', 'pause', 'ended', 'seeked', 'volumechange']) film.addEventListener(name, _onFilmChange);
    }
    const { screen } = _layout;
    node.style.width = `${screen.width}px`;
    node.style.height = `${screen.height}px`;
    _put(node, screen);
    const film = _film();
    if (film.dataset.path !== version.media_path) {
      film.dataset.path = version.media_path;
      film.src = _mediaUrl(version.media_path);
      film.muted = _bigScreenMuted;
    }
    const video = _video();
    film.setAttribute('aria-label', video.label);
    const latest = version === video.versions[video.versions.length - 1];
    const note = node.querySelector('.video-canvas-screen-note');
    note.textContent = latest && _changes.any ? _tr('version_behind', { version: _versionName(version) }) : latest ? '' : _versionName(version);
    const record = _recordOf(video, version);
    const parts = record ? record.scenes.map((scene) => scene.sec) : [1];
    const seek = node.querySelector('.video-canvas-seek');
    if (seek.dataset.parts !== parts.join()) {
      seek.dataset.parts = parts.join();
      seek.innerHTML = parts.map((part) => `<i style="flex-grow:${part}"><u></u></i>`).join('');
    }
    seek.setAttribute('aria-label', _tr('player.position'));
    node.querySelector('[data-action="film-open"]').innerHTML = _icon('maximize');
    node.querySelector('[data-action="film-open"]').setAttribute('aria-label', _tr('preview'));
    _onFilmChange();
  }

  function _onFilmChange() {
    const node = _nodes.get('screen');
    const film = _film();
    if (!film) return;
    if (!film.paused) _stopShot();
    const play = node.querySelector('[data-action="film-play"]');
    const mute = node.querySelector('[data-action="film-mute"]');
    const drawn = `${film.paused}|${film.muted}|${getLang()}`;
    if (node.dataset.drawn !== drawn) {
      node.dataset.drawn = drawn;
      play.innerHTML = _icon(film.paused ? 'play-triangle' : 'pause');
      play.setAttribute('aria-label', _tr(film.paused ? 'player.play' : 'player.pause'));
      mute.innerHTML = _icon(film.muted ? 'volume-off' : 'volume');
      mute.setAttribute('aria-label', _tr(film.muted ? 'player.unmute' : 'player.mute'));
    }
    cancelAnimationFrame(_playFrame);
    if (film.paused) _tick();
    else {
      const loop = () => {
        _tick();
        if (_film() === film && !film.paused) _playFrame = requestAnimationFrame(loop);
      };
      loop();
    }
  }

  const _filmLength = () => {
    const film = _film();
    const version = _version();
    return film && Number.isFinite(film.duration) ? film.duration : (version && version.duration_sec) || 0;
  };

  /** Move the film's own clock along the bar, one piece for each shot. */
  function _tick() {
    const node = _nodes.get('screen');
    const film = _film();
    if (!film) return;
    const total = _filmLength();
    const now = Math.min(film.currentTime || 0, total);
    node.querySelector('time').textContent = `${_clock(now)} / ${_clock(total)}`;
    const seek = node.querySelector('.video-canvas-seek');
    seek.setAttribute('aria-valuemax', String(Math.round(total)));
    seek.setAttribute('aria-valuenow', String(Math.round(now)));
    seek.setAttribute('aria-valuetext', _clock(now));
    const parts = seek.dataset.parts.split(',').map(Number);
    const sum = parts.reduce((a, b) => a + b, 0) || 1;
    let start = 0;
    [...seek.children].forEach((piece, index) => {
      const length = (parts[index] / sum) * total;
      const played = length > 0 ? Math.max(0, Math.min(1, (now - start) / length)) : 0;
      piece.firstChild.style.width = `${played * 100}%`;
      piece.classList.toggle('is-now', played > 0 && played < 1);
      start += length;
    });
  }

  function _seekTo(seconds) {
    const film = _film();
    if (film) film.currentTime = Math.max(0, Math.min(_filmLength(), seconds));
  }

  function _togglePlay() {
    const film = _film();
    if (!film) return;
    if (film.paused) film.play().catch((err) => _failed('canvas film did not play', err));
    else film.pause();
  }

  // A shot plays on its card, over its picture, one at a time and never along with the film.
  const _soloOf = (key) => (_solo && _solo.key === key && _solo.media.isConnected ? _solo : null);

  function _playShot(key) {
    const now = _soloOf(key);
    const item = _itemOf(key);
    const clip = item && _clipOf(item);
    if (!now && !clip) return;
    const media = now ? now.media : document.createElement('video');
    if (now && !media.paused) return void media.pause();
    _film()?.pause();
    if (!now) {
      _stopShot();
      _solo = { key, media, to: clip.to };
      media.className = 'video-canvas-solo';
      media.playsInline = true;
      media.muted = _bigScreenMuted;
      media.dataset.monitorResource = 'video-canvas-player';
      media.src = `${_mediaUrl(clip.path)}#t=${clip.from}`;
      for (const name of ['play', 'pause', 'ended', 'timeupdate']) media.addEventListener(name, () => _onShotPlayed(media));
      // Its part of the film has its words in it; its own clip plays under them.
      const pic = _nodes.get(key).querySelector('[data-part="pic"]');
      pic.insertBefore(media, clip.film ? null : pic.querySelector('.video-canvas-caption'));
    }
    media.play().catch((err) => {
      if (!_solo || _solo.media !== media || err.name === 'AbortError') return;
      _failed('canvas shot did not play', err);
      _stopShot();
      _warn(_tr('error.failed'));
    });
  }

  /** Back to its picture at the end of the shot, or when that picture was drawn again. The film's
   *  next shot follows at once, so every frame is asked; a hidden window has only the slower event. */
  function _onShotPlayed(media) {
    if (!_solo || _solo.media !== media) return;
    if (media.ended || !media.isConnected || media.currentTime >= _solo.to - 0.02) return _stopShot();
    const item = _itemOf(_solo.key);
    if (item) _drawPlay(item, _nodes.get(_solo.key));
    cancelAnimationFrame(_solo.frame);
    if (!media.paused) _solo.frame = requestAnimationFrame(() => _onShotPlayed(media));
  }

  function _stopShot() {
    if (!_solo) return;
    const { key, media, frame } = _solo;
    _solo = null;
    cancelAnimationFrame(frame);
    media.pause();
    media.removeAttribute('src');
    media.load();
    media.remove();
    const item = _itemOf(key);
    if (item && _nodes.has(key)) _drawPlay(item, _nodes.get(key));
  }

  function _quiet() {
    _film()?.pause();
    _stopShot();
  }

  /** Opening a shot cues the version on screen to it, when that version's shots are known. */
  function _cueShot(item) {
    const record = item.kind === 'scene' ? _recordOf(_video(), _version()) : null;
    const film = _film();
    const part = VM.partOf(record, item.id);
    if (part && film && film.paused) _seekTo(part.from);
  }

  // ── The view ─────────────────────────────────────────────────────────

  const _size = () => ({ width: _viewport().clientWidth, height: _viewport().clientHeight });
  const _view = () => (_views.get(_filmKey()) || {}).view || { x: 0, y: 0, zoom: 1 };

  /** Fitted again whenever the board or the panel changes, until the user moves it. */
  function _settleView(glide) {
    const known = _views.get(_filmKey());
    if (!known || !known.moved) _views.set(_filmKey(), { view: VM.filmView(_layout, _size()), moved: false });
    _place(glide && !!known);
  }

  function _fit() {
    // Where that is more than the film as it opens, it is a view the user chose, and stays.
    const everything = _spares().length > 0 || _layout.mode !== 'wide';
    _views.set(_filmKey(), { view: VM.filmView(_layout, _size(), everything), moved: everything });
    _place(true);
  }

  function _moveView(view, glide = false) {
    // Some of the board always stays in reach.
    const { all } = _layout.bounds;
    const { width, height } = _size();
    const keep = 80;
    _views.set(_filmKey(), {
      moved: true,
      view: {
        zoom: view.zoom,
        x: Math.max(keep - all.right * view.zoom, Math.min(width - keep - all.left * view.zoom, view.x)),
        y: Math.max(keep - all.bottom * view.zoom, Math.min(height - keep - all.top * view.zoom, view.y)),
      },
    });
    _place(glide);
  }

  let _glideTimer = 0;
  function _place(glide = false) {
    const world = _world();
    if (!world || !_layout) return;
    const { x, y, zoom } = _view();
    clearTimeout(_glideTimer);
    world.classList.toggle('is-gliding', glide);
    if (glide) _glideTimer = setTimeout(() => world.classList.remove('is-gliding'), 220);
    world.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
    const { size, tall, area } = _layout;
    const room = VM.headingRoom(_layout, zoom);
    if (_layout.mode !== 'wide' && room !== _layout.room) {
      _layout.room = room;
      if (_production()) _drawFootage();
      _spares().forEach((item, index) => { if (_nodes.has(item.key)) _put(_nodes.get(item.key), _layout.spareAt(index)); });
    }
    const high = size.height * zoom;
    const far = size.width * zoom < (tall ? 84 : 130) || zoom < 0.3;
    const snug = high < 128;
    const viewport = _viewport();
    // Words and controls keep their size at any zoom; what no longer fits is left out.
    viewport.style.setProperty('--iz', String(1 / zoom));
    viewport.style.setProperty('--paper-lines', String(Math.max(1, Math.floor((high - (snug ? 52 : 80)) / 20))));
    viewport.classList.toggle('is-far', far);
    viewport.classList.toggle('is-snug', snug);
    viewport.classList.toggle('is-tall', tall);
    viewport.classList.toggle('is-small', zoom < 0.8);
    viewport.classList.toggle('is-tight', area.width * zoom < 440);
    _drawLines();
    _placeNote();
  }

  const _boardPoint = (event) => {
    const rect = _viewport().getBoundingClientRect();
    const { x, y, zoom } = _view();
    return { x: (event.clientX - rect.left - x) / zoom, y: (event.clientY - rect.top - y) / zoom };
  };

  /** Where a card stands on the board. */
  function _spotOf(key) {
    let index = _items().findIndex((item) => item.key === key);
    if (index >= 0) return { ..._layout.slot(index), ..._sizeOf(), row: Math.floor(index / _layout.columns) };
    index = _spares().findIndex((item) => item.key === key);
    if (index >= 0) return { ..._layout.spareAt(index), ..._sizeOf(), spare: true };
    index = _footage().findIndex((card) => card.key === key);
    if (index < 0 || index >= _layout.shown) return null;
    return { ..._layout.footageAt(index), width: VM.FOOTAGE.width, height: VM.FOOTAGE.height };
  }
  const _sizeOf = () => ({ width: _layout.size.width, height: _layout.size.height });

  /** Pan just enough that a card is in view, above the next step and an open note's sheet. */
  function _reveal(key) {
    const spot = _spotOf(key);
    if (!spot) return;
    const view = _view();
    const { width, height } = _size();
    const note = _noteEl();
    const sheet = !note.hidden && note.classList.contains('is-sheet') ? note.offsetHeight + 12 : 0;
    const top = view.y + spot.y * view.zoom;
    const left = view.x + spot.x * view.zoom;
    const bottom = top + spot.height * view.zoom + 28;
    const right = left + spot.width * view.zoom;
    const floor = height - VM.EDGE.bottom - sheet;
    let { x, y } = view;
    if (bottom > floor) y -= Math.min(bottom - floor, top - 12);
    if (top < 12) y += 12 - top;
    if (left < 12) x += 12 - left;
    else if (right > width - 12) x -= Math.min(right - (width - 12), left - 12);
    if (x !== view.x || y !== view.y) _moveView({ ...view, x, y }, true);
  }

  // ── What is made from what ───────────────────────────────────────────

  /** Lines are drawn only for the open card: from a shot to its footage, or the other way. */
  function _links() {
    if (!_noteKey || _picked.size > 1 || !_production()) return [];
    const production = _production();
    const footage = _footage();
    const all = [..._items(), ..._spares()];
    const item = all.find((entry) => entry.key === _noteKey);
    const usesOf = (entry) => {
      const made = VM.takeOf(production, entry);
      return entry.kind === 'removed' || entry.kind === 'shot' ? [] : VM.shotUses(production, _video(), entry, _pendingFor(entry, made));
    };
    const link = (entry, use) => {
      const index = footage.findIndex((card) => card.key === use.key);
      return index >= 0 && index < _layout.shown ? [{ item: entry, index, use }] : [];
    };
    if (item) return usesOf(item).flatMap((use) => link(item, use));
    return all.flatMap((entry) => usesOf(entry).filter((use) => use.key === _noteKey).slice(0, 1).flatMap((use) => link(entry, use)));
  }

  function _drawLines() {
    const svg = _el('video-canvas-lines');
    if (!svg || !_layout) return;
    const links = _viewport().classList.contains('is-dragging') ? [] : _links();
    const fromFootage = !_itemOf(_noteKey);
    const cuts = [];
    svg.innerHTML = links.map(({ item, index, use }) => {
      const spot = _spotOf(item.key);
      const points = VM.linkRoute(_layout, index, spot);
      const end = points[points.length - 1];
      if (fromFootage && _canUnlink(item)) cuts.push({ item, end });
      return `<path d="${VM.roundedPath(points)}" class="${use.added ? 'is-waiting' : ''}"></path><circle cx="${points[0][0]}" cy="${points[0][1]}" r="${4 / _view().zoom}"></circle>`;
    }).join('');
    const host = _el('video-canvas-cuts');
    const signature = JSON.stringify([cuts.map(({ item, end }) => [item.key, end]), getLang()]);
    if (host.dataset.signature === signature) return;
    host.dataset.signature = signature;
    host.innerHTML = cuts.map(({ item, end }) => `<button type="button" class="video-canvas-cut" data-action="unlink" data-card="${_h(item.key)}" style="left:${end[0]}px;top:${end[1]}px" aria-label="${_h(_tr('take.remove_input', { name: _nameOf(item) }))}">${_icon('x')}</button>`).join('');
  }

  /** Footage can be taken from every shot but one still to be made and one with no request on record. */
  function _canUnlink(item) {
    if (_locked() || _shotLocked(item)) return false;
    if (item.kind === 'draft') return true;
    const made = VM.takeOf(_production(), item);
    return made ? made.take.redoable && !VM.isPaper(item) : _isRemade(item) && !_drawnByOldPage(item);
  }

  function _unlink(item) {
    return item && _canUnlink(item) ? _removeUse(_userOf(item), _noteKey) : undefined;
  }

  /** Why this shot cannot take that picture, '' when it can, or null when there is nothing to say. */
  function _cannotUse(item, source) {
    const made = VM.takeOf(_production(), item);
    if (item.kind === 'draft') {
      if (item.draft.inputs.some((input) => input.card === source.key)) return _tr('drop_used');
      if (source.kind !== 'image' && (item.draft.kind === 'image' || item.draft.method === 'frames')) return _tr('drop_image_only');
      return item.draft.method === 'frames' && item.draft.inputs.length >= 2 ? _tr('take.unavailable.frames_inputs') : '';
    }
    if (item.kind !== 'scene') return null;
    if (_shotLocked(item)) return _tr('board.locked');
    if (!made || VM.isPaper(item)) {
      if (_drawnByOldPage(item)) return _tr('error.page_scene');
      return VM.shotUses(_production(), _video(), item, _pendingFor(item, made)).some((use) => use.key === source.key) ? _tr('drop_used') : '';
    }
    if (!made.take.redoable) return _tr('take.no_request');
    const pending = _pendingOf(made.take);
    const uses = VM.shotUses(_production(), _video(), item, pending);
    if (uses.some((use) => use.key === source.key)) return _tr('drop_used');
    const frames = ((pending && pending.method) || VM.takeMethod(made.take)) === 'frames' && made.take.kind === 'video';
    if (source.kind !== 'image' && (made.take.kind === 'image' || frames)) return _tr('drop_image_only');
    return frames && uses.length >= 2 ? _tr('take.unavailable.frames_inputs') : '';
  }

  /** An old page draws this shot on its one timeline, with no room for a picture. */
  const _drawnByOldPage = (item) => item.scene.on_page_timeline && !item.scene.media_path;

  /** What adds footage to a shot and takes it out, with what waits on it. */
  const _userOf = (item) => (VM.takeOf(_production(), item) || !_isRemade(item) ? _makerOf(item)
    : { pending: _remakeOf(item), set: (fields) => _changeRemake(item, fields) });

  /** Give a picture to a shot, to be made from it. One still to be made and one whose picture is
   *  gone have nothing to make again, and show it. */
  function _use(item, source) {
    if (_locked() || _cannotUse(item, source) !== '') return undefined;
    if (_isMissing(item) || (item.kind === 'scene' && VM.isPaper(item) && !_isRemade(item))) return _showInstead(item, source.asset_id);
    return _addUse(_userOf(item), source);
  }

  /** A new shot's footage is saved as a whole, so each change waits for the one before it and is made
   *  on what that left. */
  function _setInputs({ key }, change) {
    const target = _target();
    const turn = _usesTurn.then(() => {
      const { draft } = (_acceptsTarget(target) && _itemOf(key)) || {};
      if (!draft) return undefined;
      const [now, next] = [draft.inputs, change(draft.inputs)].map((inputs) => inputs.map((input) => input.asset_id));
      return now.join('|') === next.join('|') ? undefined : _saveDraft(draft, { inputs: next });
    });
    _usesTurn = turn.catch(() => {});
    return turn;
  }

  function _addUse(maker, source) {
    const { draft } = maker;
    if (draft) return _setInputs(draft, (inputs) => [...inputs.filter((input) => input.asset_id !== source.asset_id), source]);
    const { added = [], removed = [] } = maker.pending || {};
    return removed.includes(source.key) ? maker.set({ removed: removed.filter((key) => key !== source.key) })
      : maker.set({ added: [...added, source.asset_id] });
  }

  function _removeUse(maker, key) {
    const { draft } = maker;
    if (draft) return _setInputs(draft, (inputs) => inputs.filter((input) => input.card !== key));
    const { added = [], removed = [] } = maker.pending || {};
    const kept = added.filter((id) => (VM.cardOfAsset(_production(), id) || {}).key !== key);
    return kept.length !== added.length ? maker.set({ added: kept }) : maker.set({ removed: [...removed, key] });
  }

  // ── The note: what a shot or a piece of footage is, and what can change about it ──

  const _shotLocked = (item) => !!(item.plan && item.plan.locked);
  const _boardEditable = (video) => !!(video && video.id && video.board && video.board.timeline && !video.board.drift && !video.board.outdated);
  const _readOnlyItem = (item) => _locked() || _shotLocked(item) || (_shotJob(item) || {}).status === 'running';

  function _secondsOf(item) {
    if (_step && _step.key === item.key && _step.film === _filmKey()) return _step.seconds;
    if (item.kind === 'removed') return item.removed.duration_sec;
    if (item.kind === 'shot') return 0;
    if (item.kind === 'draft') {
      const options = _lastOptions.get(`${_dir}|${item.key}`);
      const choice = options && options.kind === 'video' && !(_positionOf(item.key) && VM.leftToAgent(item.draft)) && _choiceIn(options, item.draft.choice);
      return (choice && choice.params.duration > 0 && choice.params.duration) || VM.shotSeconds(item, _video());
    }
    const made = VM.takeOf(_production(), item);
    const pending = _pendingFor(item, made);
    return pending && pending.length > 0 ? pending.length : VM.shotSeconds(item, _video());
  }

  /** What makes the picture the note shows, or null for the user's own. A finished shot's changes
   *  wait for the update; a new shot's are its own at once. */
  function _makerOf(item, still) {
    if (item && item.kind === 'draft') {
      const { draft } = item;
      const options = draft.kind === 'video' ? _draftOptionsOf(draft) : null;
      const agent = !!_positionOf(item.key) && _byAgent({ draft });
      return {
        kind: draft.kind, draft, method: draft.method, options, redoable: true, agent,
        choice: agent ? null : options && _choiceIn(options.shown, draft.choice),
        uses: draft.inputs.map((input, index) => ({ key: input.card, role: VM.inputRole(draft.method, index) })),
        set: (fields) => _saveDraft(draft, fields),
      };
    }
    const card = still || (item && item.kind === 'shot' ? item.card : null);
    const made = card ? { card, take: _stillOf(card) } : item ? VM.takeOf(_production(), item) : null;
    if (!made) return null;
    const { take } = made;
    const pending = item ? _pendingFor(item, made) : _pendingOf(take);
    const options = take.redoable && take.kind === 'video' ? _optionsOf(take, pending) : null;
    const own = VM.takeRefs(_production(), take).map((ref) => ({ key: ref.card.key }));
    const removed = new Set((pending && pending.removed) || []);
    const added = ((pending && pending.added) || []).map((id) => ({ key: (VM.cardOfAsset(_production(), id) || {}).key }));
    const method = (pending && pending.method) || VM.takeMethod(take);
    return {
      ...made, kind: take.kind, pending, method, options, redoable: take.redoable,
      choice: options && _choiceIn(options.shown, pending && pending.choice),
      uses: [...own.filter((use) => !removed.has(use.key)), ...added].map((use, index) => ({ ...use, role: VM.inputRole(method, index) })),
      set: (fields) => _change(take, fields),
    };
  }

  /** A field without a label in sight says what it is with `name`. Its words wrap; one of a single row saves on Enter. */
  const _fieldHtml = ({ label = '', name = '', hint = '', value = '', rows = 1, key, commit, data = {}, disabled = false, placeholder = '' }) => {
    if (disabled && !value) return '';
    const attributes = Object.entries(data).map(([field, given]) => `data-${field}="${_h(given)}"`).join(' ');
    const shared = `data-draft-key="${_h(key)}" data-commit="${commit}" data-original="${_h(value)}" ${attributes} ${name ? `aria-label="${_h(name)}"` : ''} ${disabled ? 'readonly' : ''} placeholder="${_h(placeholder)}"`;
    return `<label class="video-canvas-field">${label || hint ? `<span class="video-canvas-field-label">${_h(label)}${hint ? `<em>${_h(hint)}</em>` : ''}</span>` : ''}<textarea class="form-input" rows="${rows}" ${shared}>${_h(value)}</textarea></label>`;
  };
  const _rowHtml = (label, content) => `<div class="video-canvas-row"><span class="video-canvas-field-label">${_h(label)}</span>${content}</div>`;
  const _remarkHtml = (text, warns = false) => (text ? `<p class="video-canvas-remark${warns ? ' is-warn' : ''}" ${warns ? 'role="alert"' : ''}>${_h(text)}</p>` : '');

  /** The words the picture is made from, or what the storyboard says of it. */
  function _pictureFields(item, maker, readOnly) {
    if (item.kind === 'removed') return '';
    if (maker && maker.draft) {
      return _fieldHtml({
        label: _tr('take.prompt'), value: maker.draft.prompt, rows: 3, key: `draft-prompt:${_cid}|${_dir}|${maker.draft.id}`, commit: 'draft',
        data: { draft: maker.draft.id }, disabled: readOnly, placeholder: _tr('shot_empty'),
      });
    }
    if (maker && (maker.redoable || maker.take.prompt)) {
      const words = maker.pending && maker.pending.prompt !== undefined ? maker.pending.prompt : maker.take.prompt;
      return _fieldHtml({
        label: _tr('take.prompt'), hint: maker.redoable && !readOnly ? _tr('redo_if_changed') : '', value: words, rows: 3,
        key: `prompt:${_cid}|${_dir}|${maker.take.asset_id}`, commit: 'prompt', disabled: readOnly || !maker.redoable,
      });
    }
    const design = item.scene ? item.scene.design : item.plan;
    if (!design) return '';
    return ['action', 'camera'].filter((slot) => item.scene || design[slot]).map((slot) => _fieldHtml({
      label: _tr(`board.${slot}`), hint: slot === 'action' && !readOnly && _isRemade(item) ? _tr('redo_if_changed') : '',
      value: design[slot] || '', rows: slot === 'action' ? 2 : 1,
      key: `design:${_cid}|${_dir}|${_video().id}|${item.id}|${slot}`, commit: 'design',
      data: { scene: item.id, slot }, disabled: readOnly || !item.scene,
      placeholder: slot === 'action' && !readOnly ? _tr('shot_empty') : '',
    })).join('');
  }

  /** Every word on screen can be changed, a chart's labels and a source line too. More of them than
   *  this are on a page of the note, so that they do not bury the rest of the shot. */
  const WORDS_IN_NOTE = 3;
  const _wordsApart = (item) => !!item && item.kind === 'scene' && item.scene.texts.length > WORDS_IN_NOTE;

  /** One field for each of a shot's words, told apart by a number or, in the list of them, by what they say. */
  function _screenFields({ scene }, readOnly, listed) {
    const { texts } = scene;
    return texts.map((text, index) => {
      const name = texts.length > 1 ? _tr('words', { n: index + 1 }) : _tr('board.screen');
      return _fieldHtml({
        ...(listed ? { name } : { label: name }), value: text.value,
        key: `text:${_cid}|${_dir}|${_video().id}|${scene.id}|${text.slot}`, commit: 'text', data: { scene: scene.id, slot: text.slot },
        disabled: readOnly, placeholder: _tr('no_words'),
      });
    }).join('');
  }

  const _pageRowHtml = (page, label, text, disabled = false) => _rowHtml(label, `<button type="button" class="video-canvas-settings-row" data-action="${page}" ${disabled ? 'disabled' : ''}><span>${_h(text)}</span>${_icon('chevron-right')}</button>`);

  function _wordFields(item, readOnly) {
    if (item.kind === 'plan') {
      const { plan } = item;
      return [['screen', plan.screen], ['line', plan.line]].filter(([, value]) => value)
        .map(([slot, value]) => _rowHtml(_tr(slot === 'line' ? 'narration_label' : 'board.screen'), `<span class="video-canvas-words">${_h(value)}</span>`)).join('');
    }
    if (item.kind !== 'scene') return '';
    const { scene } = item;
    const words = _wordsApart(item)
      ? _pageRowHtml('words', _tr('words_on_screen'), _tr('words_count', { n: scene.texts.length })) : _screenFields(item, readOnly, false);
    const narration = !scene.narration ? '' : scene.narration_editable
      ? _fieldHtml({
        label: _tr('narration_label'), value: scene.narration, rows: 2, key: `narration:${_cid}|${_dir}|${_video().id}|${scene.id}`,
        commit: 'narration', data: { scene: scene.id }, disabled: readOnly,
      })
      : _rowHtml(_tr('narration_label'), `<span class="video-canvas-words">${_h(scene.narration)}</span>`);
    return words + narration;
  }

  // The voices a film's narration can take, asked the first time a note shows them.
  const _voicesOf = (video) => _ask('videoCanvas.voices', { video: video.id });
  const _voiceValue = (voice) => JSON.stringify([voice.route_ref, voice.voice_ref]);

  /** The film's one voice. The one it has stays the choice shown even when no service lists it. */
  function _voiceSpec(video, readOnly) {
    const answer = _voicesOf(video);
    const voices = (answer && answer.ok && answer.voices) || [];
    const services = new Set(voices.map((voice) => voice.route_ref));
    const options = voices.map((voice) => ({ value: _voiceValue(voice), label: voice.name, ...(services.size > 1 ? { hint: voice.route_name } : {}) }));
    const listed = (voice) => options.some((option) => option.value === _voiceValue(voice));
    if (video.voice_wanted && !listed(video.voice_wanted)) options.unshift({ value: _voiceValue(video.voice_wanted), label: video.voice_wanted.name });
    if (!listed(video.voice)) options.unshift({ value: _voiceValue(video.voice), label: _tr(!answer ? 'voice_loading' : answer.ok ? 'voice_current' : 'voice_unavailable') });
    const target = _target();
    return {
      options,
      value: _voiceValue(video.voice_wanted || video.voice),
      ariaLabel: _tr('voice'),
      disabled: readOnly || !answer || !answer.ok,
      onChange: (value) => {
        const [route, voice] = JSON.parse(value);
        return _edit({ kind: 'set_voice', video: video.id, route_ref: route, voice_ref: voice }, target);
      },
    };
  }

  /** The lengths a new shot can be made at. */
  const _lengthsOf = (maker) => (maker.agent ? VM.AGENT_SHOT_SECONDS : ((maker.choice && maker.choice.durations) || []).filter((seconds) => seconds > 0));

  /** How this shot's length can change, or null where nothing here changes it. */
  function _lengthOf(item, maker) {
    if (item.kind === 'draft') return item.draft.kind === 'video' && _lengthsOf(maker).length > 1 ? 'choices' : null;
    if (item.kind !== 'scene') return null;
    if (item.scene.trim) return 'trim';
    return _boardEditable(_video()) && item.plan ? 'board' : null;
  }

  function _lengthHtml(item, maker, readOnly) {
    const seconds = _secondsOf(item);
    if (!seconds) return '';
    const text = `<span>${_h(_seconds(seconds))}</span>`;
    const means = readOnly ? null : _lengthOf(item, maker);
    if (!means) return _rowHtml(_tr('new_shot.duration'), text);
    const lengths = means === 'choices' ? _lengthsOf(maker) : [];
    const shortest = means === 'choices' ? lengths[0] : 0.5;
    const longest = means === 'choices' ? lengths[lengths.length - 1] : Infinity;
    return _rowHtml(_tr('new_shot.duration'), `<span class="video-canvas-stepper">
      ${_iconButton('shorter', 'minus', _tr('shorter'), seconds <= shortest ? 'disabled' : '')}${text}${_iconButton('longer', 'plus', _tr('longer'), seconds >= longest ? 'disabled' : '')}</span>`);
  }

  const _useHtml = (card, remove, part = '') => `<span class="video-canvas-use">
      <button type="button" data-action="show-footage" data-card="${_h(card.key)}" aria-label="${_h(card.label)}">${_mediaHtml({ path: _mediaOf(card).media_path, kind: _mediaOf(card).kind }, '')}</button>
      ${part ? `<small>${_h(part)}</small>` : ''}
      ${remove ? `<button type="button" class="video-canvas-cut" data-action="${remove}" data-card="${_h(card.key)}" aria-label="${_h(_tr('take.remove_input', { name: card.label }))}">${_icon('x')}</button>` : ''}
    </span>`;
  const _usesRow = (label, uses, add) => `<div class="video-canvas-field"><span class="video-canvas-field-label">${_h(label)}</span><div class="video-canvas-uses">${uses.join('')}${add}</div></div>`;

  function _usesHtml(maker, readOnly) {
    const editable = maker.redoable && !readOnly;
    const framed = maker.method === 'frames' && maker.kind === 'video';
    const uses = maker.uses.map((use) => ({ ...use, card: _cardOf(use.key) })).filter((use) => use.card);
    if (!uses.length && !editable) return '';
    const full = framed && uses.length >= 2;
    return _usesRow(_tr('take.references'),
      uses.map(({ role, card }) => _useHtml(card, editable ? 'use-remove' : '', framed && role !== 'reference' ? _tr(`take.role.${role}`) : '')),
      editable && !full ? `<button type="button" class="video-canvas-use-add" data-action="use-add" aria-haspopup="menu">${_icon('plus')}${_h(_tr('take.add_reference'))}</button>` : '');
  }

  /** The footage of a shot no model made. VideoStudio makes the shot again once it changes. */
  function _materialsHtml(item, readOnly) {
    if (_drawnByOldPage(item)) return '';
    const editable = !readOnly;
    const uses = VM.shotUses(_production(), _video(), item, _remakeOf(item)).map((use) => _cardOf(use.key)).filter(Boolean);
    if (!uses.length && !editable) return '';
    return _usesRow(_tr('board.materials'), uses.map((card) => _useHtml(card, editable && _isRemade(item) ? 'use-remove' : '')),
      editable ? `<button type="button" class="video-canvas-use-add" data-action="use-add" aria-haspopup="menu">${_icon('plus')}${_h(_tr('add_footage'))}</button>` : '');
  }

  /** The settings a shot is made with, in a line: its model, then what differs from shot to shot. */
  function _settingsText(maker) {
    const { choice } = maker;
    if (maker.agent) return _tr('take.model_auto');
    if (!choice) return maker.options && maker.options.failed ? _tr('take.unavailable.other') : '…';
    const { params } = choice;
    return [
      _choiceShort(choice),
      params.resolution,
      typeof params.audio === 'boolean' ? _tr(params.audio ? 'take.sound' : 'take.silent') : '',
    ].filter(Boolean).join(' · ');
  }

  function _resultsHtml(card, shown, readOnly) {
    if (card.results.length < 2) return '';
    return _rowHtml(_tr('pick_result', { n: card.results.length }), `<span class="video-canvas-results" role="group" aria-label="${_h(_tr('pick_result', { n: card.results.length }))}">${card.results.map((take, index) => `<button type="button" data-action="result" data-asset="${_h(take.asset_id)}"
        aria-pressed="${take.asset_id === shown.asset_id}" aria-label="${_h(_tr('shot_position', { n: index + 1, total: card.results.length }))}" ${readOnly ? 'disabled' : ''}>${_mediaHtml({ path: take.media_path, kind: take.kind }, '')}</button>`).join('')}</span>`);
  }

  /** The note's buttons: make it again, use my own picture, put it back. */
  function _actionsHtml(item, still, maker, readOnly) {
    if (readOnly) return '';
    const buttons = [];
    if (item && (item.kind === 'removed' || item.kind === 'shot')) buttons.push(_button('put-back', _tr('put_back'), { disabled: !_canPlace() || _isMoving(item) }));
    else if (item && item.kind === 'draft') {
      // One in the film is made at the update, with the rest.
      if (_positionOf(item.key)) return '';
      buttons.push(_makeButton(maker, _tr('take.generate')));
      if (item.draft.kind === 'video') buttons.push(_button('put-back', _tr('put_in'), { disabled: !_canPlace() }));
    } else if (still) {
      if (maker && maker.redoable) buttons.push(_makeButton(maker, _tr('redo_shot')));
    } else {
      const paper = VM.isPaper(item);
      if (maker && maker.redoable && !paper) {
        const quote = _priceOf(maker);
        const resume = !!(quote && quote.ok !== false && quote.resume);
        // A request that never came back is collected first, as it was asked and at no new charge.
        if (resume) buttons.push(_makeButton(maker, _tr('take.collect')));
        else if (maker.pending) buttons.push(_button('redo-cancel', _tr('redo_cancel')));
        else {
          buttons.push(_button('redo', _tr('redo_shot'), { disabled: _reasonOf(maker) !== '' }));
        }
      }
      if (item.kind === 'scene' && maker && !_drawnByOldPage(item)) buttons.push(_button('swap', _tr('swap_picture'), { attrs: 'aria-haspopup="menu"' }));
      if (item.kind === 'plan') buttons.push(_button('board-shot', _tr('board.expand')));
    }
    return buttons.length ? `<div class="video-canvas-note-actions">${buttons.join('')}</div>` : '';
  }

  const _makingKey = (maker) => `${_dir}|${maker.draft ? maker.draft.key : maker.take.asset_id}`;

  /** Made at once when pressed, so it names its price. */
  function _makeButton(maker, label) {
    const quote = _priceOf(maker);
    const making = _making.has(_makingKey(maker));
    const resume = !!(quote && quote.ok !== false && quote.resume);
    const text = making ? _tr('take.submitting') : resume ? _tr('take.collect') : label;
    return _button('make', text, { disabled: making || !quote || quote.ok === false || (!resume && _reasonOf(maker) !== '') });
  }

  /** Why the shot cannot be made as it is set, in words, or ''. */
  function _reasonOf(maker) {
    if (maker.agent) return '';
    const options = maker.options && maker.options.shown;
    const reason = (maker.choice && maker.choice.unavailable) || (options && options.unavailable);
    return reason ? _unavailableText(reason) : '';
  }

  function _remarkOf(item, maker, readOnly) {
    const job = _shotJob(item);
    if (job && job.status === 'running') return [_tr('redoing'), false];
    if (_isMissing(item)) return [_tr('picture_missing'), true];
    if (_shotLocked(item)) return [_tr('board.locked'), false];
    if (_locked()) return [_tr('look_only'), false];
    if (job && job.status === 'failed') return [_tr('take.failed'), true];
    if (_missedIn().has(item.key)) return [_tr('take.failed'), true];
    if (item.kind === 'removed' || item.kind === 'plan') return ['', false];
    if (item.scene && item.scene.on_page_timeline) return [_tr('page_scene_note'), false];
    if (!maker) return ['', false];
    if (!maker.redoable) return [_tr('take.no_request'), false];
    // The bar says it for a shot in the film.
    if (maker.draft && _unsavedOf(maker.draft) && !_waiting().some((entry) => entry.item.key === item.key)) return [_unsavedOf(maker.draft).why, true];
    if (maker.agent) return ['', false];
    const quote = readOnly ? null : _priceOf(maker);
    if (quote && quote.ok !== false && quote.resume) return [_tr('take.resume'), false];
    const reason = _reasonOf(maker);
    if (reason) return [reason, true];
    if (quote && quote.ok === false && !(maker.draft && !maker.draft.prompt.trim())) return [_refusalMessage(quote), true];
    if (quote && quote.ok && !quote.sufficient) return [_tr('error.route_unavailable'), true];
    if (quote && quote.ok && quote.own_key) return [_tr('next.own_key'), false];
    return ['', false];
  }

  function _headHtml(number, title, menu) {
    return `<header class="video-canvas-note-head">${number ? `<i>${_h(number)}</i>` : ''}<b>${_h(title)}</b>${menu ? _iconButton('note-menu', 'more-horizontal', _tr('card_menu'), 'aria-haspopup="menu"') : ''}</header>`;
  }

  function _drawShotNote(note, item) {
    const lang = getLang();
    const readOnly = _readOnlyItem(item);
    const maker = _makerOf(item);
    const position = _positionOf(item.key);
    const video = _video();
    // A field saves only for the visit it was drawn on, so another visit draws it again.
    const visit = [_dir, _lifetime, lang, readOnly];
    const paper = item.kind === 'scene' && VM.isPaper(item);
    const words = item.kind === 'scene' ? [item.scene.texts, item.scene.narration, item.scene.narration_editable] : item.plan ? [item.plan.screen, item.plan.line] : [];
    const made = maker && !maker.draft ? [maker.take.asset_id, maker.take.prompt, maker.redoable, _fieldRevision] : maker ? [maker.draft.id] : [item.scene && item.scene.design, item.plan && [item.plan.action, item.plan.camera]];
    const voice = item.kind === 'scene' && item.scene.narration_editable && video.voice;
    _patch(note, 'head', JSON.stringify([position, _titleOf(item), lang]), _headHtml(position ? String(position).padStart(2, '0') : _tr('spare'), _titleOf(item), true));
    _patch(note, 'picture', JSON.stringify([made, visit]), _pictureFields(item, maker, readOnly));
    // Its picture comes before its words, which can be many.
    const shown = item.kind === 'scene' && !maker ? _materialsHtml(item, readOnly) : '';
    _patch(note, 'shown', shown, shown);
    _patch(note, 'words', JSON.stringify([words, visit]), _wordFields(item, readOnly));
    _patch(note, 'voice', JSON.stringify([!!voice, lang]), voice ? _rowHtml(_tr('voice'), '<span class="video-canvas-select" data-select="voice"></span>') : '');
    if (voice) _mountSelect(note, 'voice', _voiceSpec(video, readOnly));
    const length = _lengthHtml(item, maker, readOnly);
    _patch(note, 'length', length, length);
    const uses = maker && !paper ? _usesHtml(maker, readOnly) : '';
    _patch(note, 'uses', uses, uses);
    const settings = maker && maker.kind === 'video' && maker.redoable && !paper ? _settingsText(maker) : '';
    _patch(note, 'settings', JSON.stringify([settings, readOnly, lang]), settings
      ? _pageRowHtml('settings', _tr('take.settings'), settings, readOnly) : '');
    const results = maker && maker.card && !paper ? _resultsHtml(maker.card, maker.take, readOnly) : '';
    _patch(note, 'results', results, results);
    const [remark, warns] = _remarkOf(item, maker, readOnly);
    _patch(note, 'remark', JSON.stringify([remark, warns]), _remarkHtml(remark, warns));
    const actions = _actionsHtml(item, null, maker, readOnly);
    _patch(note, 'actions', actions, actions);
  }

  function _segmentsHtml(setting, title, options, value, remark = '') {
    return `<div class="video-canvas-field"><span class="video-canvas-field-label">${_h(title)}</span>
      <div class="video-canvas-segments" role="group" aria-label="${_h(title)}">${options.map((option) => `<button type="button" data-action="set" data-focus="${_h(`${setting}:${option.value}`)}" data-setting="${setting}" data-value="${_h(option.value)}"
        aria-pressed="${String(option.value) === String(value)}" ${option.disabled ? 'disabled' : ''}>${_h(option.label)}</button>`).join('')}</div>
      ${remark ? `<small>${_h(remark)}</small>` : ''}</div>`;
  }

  /** The note's second page: how this one shot is made. A choice its model does not have is not
   *  listed; one it cannot take with this footage is greyed out, with why under it. */
  function _drawSettings(note, item) {
    const lang = getLang();
    const maker = _makerOf(item);
    const { choice, options } = maker;
    const changed = maker.draft
      ? !!(maker.draft.choice || (maker.draft.resolution && maker.draft.resolution !== DRAFT_RESOLUTION) || maker.draft.audio || maker.draft.method === 'frames')
      : !!maker.pending && ['choice', 'resolution', 'audio', 'method'].some((name) => maker.pending[name] !== undefined);
    _patch(note, 'head', JSON.stringify(['settings', changed, lang]), `<header class="video-canvas-note-head">
      ${_iconButton('note-back', 'chevron-left', t('common.back'))}<b>${_h(_tr('take.settings'))}</b>${changed ? `<button type="button" class="video-canvas-text-btn" data-action="settings-reset">${_h(t('chat.form.reset'))}</button>` : ''}</header>`);
    const choices = (options && options.shown && options.shown.choices) || [];
    _patch(note, 'model', JSON.stringify([choices.length > 0, lang]), choices.length
      ? `<div class="video-canvas-field"><span class="video-canvas-field-label">${_h(_tr('take.model'))}</span><span class="video-canvas-select" data-select="model"></span></div>` : '');
    if (choices.length) {
      // In a film Auto leaves the shot to VideoStudio, so no other Auto stands beside it.
      const auto = maker.agent || (maker.draft && _positionOf(item.key) && !VM.leftToAgent(maker.draft));
      const models = _modelOptions(auto ? choices.filter((entry) => !entry.automatic) : choices, choice && choice.id);
      _mountSelect(note, 'model', {
        options: auto ? [{ value: '', label: _tr('take.model_auto') }, ...models] : models,
        value: (choice && choice.id) || '', ariaLabel: _tr('take.model'),
        onChange: (value) => { const now = _itemOf(_noteKey); return now && _makerOf(now).set(value ? { choice: value } : NEW_SHOT_SETTINGS); },
      });
    }
    const params = (choice && choice.params) || {};
    const framed = maker.method === 'frames';
    const segments = [];
    if (choice && maker.draft && choice.ratios.length > 1) {
      segments.push(_segmentsHtml('ratio', _tr('new_shot.ratio'), choice.ratios.map((value) => ({ value, label: value === 'adaptive' && framed ? _tr('new_shot.ratio_adaptive') : value })), params.ratio));
    }
    if (choice && choice.resolutions.length) {
      segments.push(_segmentsHtml('resolution', _tr('take.resolution'), choice.resolutions.map((value) => ({ value, label: value })), params.resolution));
    }
    if (choice) {
      segments.push(_segmentsHtml('audio', _tr('take.audio'), [
        { value: false, label: _tr('take.silent'), disabled: !choice.silent }, { value: true, label: _tr('take.sound') },
      ], params.audio !== false, choice.silent ? '' : _tr('take.unavailable.silent')));
      if (maker.uses.length && options.shown.method) {
        const reason = choice.frames === 'none' ? _tr('take.unavailable.frames') : options.shown.frames_fit === false ? _tr('take.unavailable.frames_inputs') : '';
        segments.push(_segmentsHtml('method', _tr('take.method'), [
          { value: 'references', label: _tr('take.method_references') }, { value: 'frames', label: _tr('take.method_frames'), disabled: !!reason && !framed },
        ], maker.method, reason));
      }
    }
    _patch(note, 'segments', segments.join(''), segments.join(''));
    const quote = maker.agent ? null : _priceOf(maker);
    const reason = _reasonOf(maker) || (quote && quote.ok === false ? _refusalMessage(quote) : '');
    const about = maker.agent ? _tr('new_shot.auto_hint') : '';
    _patch(note, 'price', JSON.stringify([about, reason]), reason ? _remarkHtml(reason, true) : _remarkHtml(about));
  }

  /** Keep a part of a clip, by its start and end. The steps beside the length only move its end. */
  function _drawWords(note, item) {
    const lang = getLang();
    const readOnly = _readOnlyItem(item);
    _patch(note, 'head', lang, `<header class="video-canvas-note-head">${_iconButton('note-back', 'chevron-left', t('common.back'))}<b>${_h(_tr('words_on_screen'))}</b></header>`);
    _patch(note, 'texts', JSON.stringify([item.scene.texts, _dir, _lifetime, lang, readOnly]), _screenFields(item, readOnly, true));
  }

  function _drawTrim(note, item) {
    const { trim } = item.scene;
    const input = (edge, value) => `<label class="video-canvas-field"><span class="video-canvas-field-label">${_h(_tr(`trim_${edge}`))}</span>
      <input type="number" class="form-input" min="0" step="any" value="${+value.toFixed(6)}" data-trim="${edge}"></label>`;
    _patch(note, 'head', getLang(), `<header class="video-canvas-note-head">${_iconButton('note-back', 'chevron-left', t('common.back'))}<b>${_h(_tr('trim'))}</b></header>`);
    _patch(note, 'trim', JSON.stringify([trim, getLang()]), `<div class="video-canvas-trim">${input('from', trim.start)}${input('to', trim.end)}</div>
      <div class="video-canvas-note-actions">${_button('trim-save', t('common.save'))}</div>`);
  }

  function _creditHtml(credit) {
    if (!credit) return '';
    const text = [credit.source, credit.author, credit.license].filter(Boolean).join(' · ');
    return credit.url ? `<a class="video-canvas-credit" href="${_h(credit.url)}">${_h(text)}</a>` : `<span class="video-canvas-credit">${_h(text)}</span>`;
  }

  function _drawFootageNote(note, card) {
    const lang = getLang();
    const readOnly = _locked();
    const visit = [_dir, _lifetime, lang, readOnly];
    _patch(note, 'head', JSON.stringify([card.label, lang]), _headHtml('', card.label, true));
    if (card.key === VM.PRODUCT_CARD_KEY) {
      _patch(note, 'facts', JSON.stringify([card.facts, visit]), card.facts.map((fact, index) => _fieldHtml({
        label: index ? '' : _tr('fact_text'), hint: fact.source === 'unverified' ? _tr('fact_unverified') : '', value: fact.text,
        key: `fact:${_cid}|${_dir}|${fact.id}`, commit: 'fact', data: { fact: fact.id }, disabled: readOnly,
      })).join('') + _remarkHtml(_tr('product_hint')));
      return;
    }
    const still = card.results ? card : null;
    const media = _mediaOf(card);
    _patch(note, 'media', JSON.stringify([media.media_path, lang]), `<button type="button" class="video-canvas-note-media" data-action="preview" aria-label="${_h(_tr('preview'))}">${_mediaHtml({ path: media.media_path, kind: media.kind }, card.label)}</button>`);
    const credit = _creditHtml(card.credit);
    _patch(note, 'credit', credit, credit);
    const count = [..._items(), ..._spares()].filter((item) => {
      const made = VM.takeOf(_production(), item);
      return (item.kind === 'scene' || item.kind === 'plan' || item.kind === 'draft')
        && VM.shotUses(_production(), _video(), item, _pendingFor(item, made)).some((use) => use.key === card.key);
    }).length;
    const about = _remarkHtml(count ? _tr('used_by', { n: count }) : _tr(VM.placedByPage(_production(), _assetIdOf(card)) ? 'error.page_picture' : 'used_by_none')) + _remarkHtml(readOnly ? '' : _tr('drag_hint'));
    _patch(note, 'about', about, about);
    if (!still) return;
    const maker = _makerOf(null, still);
    const job = _jobOf({ kind: 'redo', shot: card.key });
    const running = !!job && job.status === 'running';
    const locked = readOnly || running;
    _patch(note, 'picture', JSON.stringify([maker.take.asset_id, maker.take.prompt, maker.redoable, _fieldRevision, visit, running]), _pictureFields({ kind: 'shot' }, maker, locked));
    const uses = _usesHtml(maker, locked);
    _patch(note, 'uses', uses, uses);
    const results = _resultsHtml(still, maker.take, locked);
    _patch(note, 'results', results, results);
    const quote = maker.redoable && !locked ? _priceOf(maker) : null;
    const remark = running ? _tr('redoing') : job && job.status === 'failed' ? _tr('take.failed') : !maker.redoable ? _tr('take.no_request')
      : quote && quote.ok === false ? _refusalMessage(quote) : quote && quote.resume ? _tr('take.resume') : '';
    _patch(note, 'remark', remark, _remarkHtml(remark, !running && !!remark && maker.redoable && !(quote && quote.resume)));
    const actions = _actionsHtml(null, still, maker, locked);
    _patch(note, 'actions', actions, actions);
  }

  function _drawNote() {
    const note = _noteEl();
    if (!note) return;
    const item = _isOpen() && _noteKey && _picked.size < 2 ? _itemOf(_noteKey) : null;
    const card = item || !_isOpen() || !_noteKey || _picked.size > 1 ? null : _cardOf(_noteKey);
    if (!item && !card) {
      _closeSelects(note);
      note.hidden = true;
      note.innerHTML = '';
      note.dataset.for = '';
      return;
    }
    if (_page === 'settings' && (!item || !_makerOf(item) || _readOnlyItem(item))) _page = 'main';
    if (_page === 'trim' && (!item || !item.scene || !item.scene.trim || _readOnlyItem(item))) _page = 'main';
    if (_page === 'words' && !_wordsApart(item)) _page = 'main';
    const shows = `${_page}|${_noteKey}`;
    if (note.dataset.for !== shows) {
      _patching = true;
      _closeSelects(note);
      note.innerHTML = '';
      _patching = false;
      note.dataset.for = shows;
      note.scrollTop = 0;
    }
    note.hidden = false;
    note.setAttribute('aria-label', item ? _nameOf(item) : card.label);
    if (card) _drawFootageNote(note, card);
    else if (_page === 'settings') _drawSettings(note, item);
    else if (_page === 'trim') _drawTrim(note, item);
    else if (_page === 'words') _drawWords(note, item);
    else _drawShotNote(note, item);
    _placeNote();
  }

  function _placeNote() {
    const note = _noteEl();
    if (!note || note.hidden || !_layout) return;
    const spot = _spotOf(_noteKey) || { ..._layout.footageAt(_layout.shown), width: VM.FOOTAGE.width, height: VM.FOOTAGE.height };
    const at = VM.notePlace({ layout: _layout, view: _view(), viewport: _size(), card: spot, height: note.offsetHeight });
    note.classList.toggle('is-sheet', !!at.sheet);
    note.style.transform = at.sheet ? '' : `translate(${at.x}px, ${at.y}px)`;
  }

  /** Open a card's note. What was typed in the one before is saved as its field loses focus. */
  function _openNote(key, { focus = false } = {}) {
    if (_noteKey !== key && _noteEl().contains(document.activeElement)) document.activeElement.blur();
    const item = _itemOf(key);
    _noteKey = key;
    _page = 'main';
    // A shot that is in the work can be talked about; its chip goes over the composer.
    _pickOnly(item && item.kind !== 'draft' && _positionOf(key) ? key : '');
    if (item) _cueShot(item);
    _render();
    _reveal(key);
    if (!focus) return;
    const note = _noteEl();
    (note.querySelector('textarea:not([readonly]), input:not([readonly])') || note.querySelector('button'))?.focus({ preventScroll: true });
  }

  function _openPage(page) {
    _page = page;
    _drawNote();
    _noteEl().querySelector('[data-action="note-back"]').focus({ preventScroll: true });
  }

  function _closeNote() {
    const note = _noteEl();
    const back = note && note.contains(document.activeElement) ? _noteKey : '';
    if (back) document.activeElement.blur();
    _noteKey = '';
    _page = 'main';
    _picked.clear();
    _render();
    if (back) _nodes.get(back)?.querySelector('.video-canvas-face')?.focus({ preventScroll: true });
  }

  /** Several shots picked are only for one message about them all. */
  function _pick(key) {
    if (_noteEl().contains(document.activeElement)) document.activeElement.blur();
    if (_picked.has(key)) _picked.delete(key);
    else _picked.add(key);
    _noteKey = _picked.size === 1 ? [..._picked][0] : '';
    _page = 'main';
    _render();
  }

  // ── The next step ────────────────────────────────────────────────────

  function _barHtml(text, detail, buttons = '', progress = null) {
    return `${progress === null ? '' : `<span class="video-canvas-next-progress"><i style="width:${Math.round(progress * 100)}%"></i></span>`}
      <p><span>${_h(text)}</span>${detail ? `<small>${_h(detail)}</small>` : ''}</p>${buttons}`;
  }

  function _nextStep() {
    const video = _video();
    return VM.nextStep({
      video,
      busy: _readOnly(),
      run: _run(),
      job: _videoJob(video),
      items: _items(),
      changes: _changes,
      waiting: _waiting().length,
      unsaved: !!(video && video.board && _boards && _boards.dirty(video)),
      staged: !!(video && video.board && _boards && _boards.staged(video)),
    });
  }

  /** Nothing says what this shot is to show. VideoStudio can go by its footage alone, and by what a
   *  shot shows already when that stays. */
  function _saysNothing({ item, draft, take, pending, remake }) {
    if (remake) return _pictureOut(item) && !_actionOf(item).trim() && !VM.shotUses(_production(), _video(), item, remake).length;
    if (draft) return !draft.prompt.trim() && !(draft.inputs.length && _byAgent({ draft }));
    return !String(pending.prompt ?? take.prompt ?? '').trim();
  }

  /** Explain the operations and configured services used by this update. */
  function _costText(waiting) {
    const kept = _unsavedHere();
    if (kept) return kept.why;
    if (!waiting.length) return VM.agentUpdateMessage(_video(), t) ? _tr('next.by_agent') : '';
    if (waiting.some((entry) => !entry.take && _saysNothing(entry))) return _tr('shot_empty');
    const made = waiting.filter((entry) => !_byAgent(entry));
    if (!made.length) return _tr('next.by_agent');
    const check = VM.generationCheck(made.map((entry) => _priceOf(entry)));
    const make = _tr('next.make', { n: made.length });
    const rest = made.length < waiting.length ? ` · ${_tr('next.by_agent')}` : '';
    if (!check) return `${make} · ${_tr('take.pricing')}${rest}`;
    if (!check.ok) return `${make} · ${_refusalMessage(check)}`;
    return `${make}${check.newRequests ? ` · ${_tr('next.own_key')}` : ''}${rest}`;
  }

  function _drawNext() {
    const bar = _el('video-canvas-next');
    if (!bar) return;
    const video = _video();
    const step = _isOpen() ? _nextStep() : { kind: 'none' };
    const lang = getLang();
    const go = (action, label, options = {}) => _button(action, label, { primary: true, ...options });
    let html = '';
    let model = false;
    const version = video && video.versions[video.versions.length - 1];
    const following = _versionName({ id: `v${Math.max(0, ...((video && video.versions) || []).map((item) => Number(/^v(\d+)$/.exec(item.id)?.[1] || 0))) + 1}` });
    switch (step.kind) {
      case 'none': break;
      case 'working':
        html = _barHtml(step.total ? _tr('next.progress', { done: step.done, total: step.total }) : _tr('read_only'), step.total ? _tr('look_only') : '',
          _button('stop', t('chat.task_stop')), step.total ? step.done / step.total : null);
        break;
      case 'making':
        html = _barHtml(_tr('next.progress', { done: step.done, total: step.total }), step.stopping ? '' : _tr('next.then_render', { version: following }),
          _button('stop', t('chat.task_stop'), { disabled: step.stopping }), step.total ? step.done / step.total : 0);
        break;
      case 'rendering': {
        const percent = step.phase === 'render' && step.progress !== null ? step.progress : null;
        html = _barHtml(step.phase === 'deliver' ? _tr('status.delivering') : _tr('next.rendering', { version: following }), percent === null ? '' : `${Math.round(percent * 100)}%`,
          step.phase === 'deliver' ? '' : _button('stop', t('chat.task_stop')), percent);
        break;
      }
      case 'held': {
        const { review } = _videoJob(video);
        const names = review.scenes.flatMap(({ id }) => {
          const index = video.scenes.findIndex((scene) => scene.id === id);
          return index < 0 ? [] : [_tr('kind.shot', { n: index + 1 })];
        });
        html = _barHtml(_tr('held_stills.message', { percent: review.percent }), new Intl.ListFormat(lang).format(names),
          _button('review-preview', _tr('held_stills.preview')) + _button('review-edit', _tr('held_stills.edit')) + go('review-deliver', _tr('held_stills.deliver')));
        break;
      }
      case 'stale': html = _barHtml(_tr('board.stale'), '', _button('open-board', _tr('board.expand'))); break;
      case 'unsaved': html = _barHtml(_tr('next.unsaved'), '', go('open-board', _tr('board.expand'))); break;
      case 'staged': html = _barHtml(_tr('next.staged'), '', _button('open-board', _tr('board.expand'))); break;
      case 'confirm': {
        const review = _reviewOf(video);
        model = !!(review && review.ok && !review.disabled);
        html = _barHtml(_tr('next.review'), review && review.ok && review.disabled ? _tr('board.no_model') : '',
          (model ? '<span class="video-canvas-select" data-select="film-model"></span>' : '') + go('confirm', _tr('board.confirm'), { disabled: !review || !review.ok || _askingAgent.has(_filmKey()) }));
        break;
      }
      case 'failed': {
        const missing = _items().filter(_isMissing).map((item) => _tr('kind.shot', { n: _positionOf(item.key) }));
        html = _barHtml(_tr(step.code === 'E_VIDEO_SHIP_REVIEW_EXPIRED' ? 'held_stills.expired' : 'status.failed'),
          missing.length ? _tr('next.picture_missing', { shots: new Intl.ListFormat(lang).format(missing) }) : '',
          _button('fix-with-agent', _tr('fix_with_agent')) + go('update', _tr('update')));
        break;
      }
      case 'first': html = _barHtml(_tr('status.not_rendered'), step.waiting || _unsavedHere() ? _costText(_waiting()) : '', go('update', _tr('next.start'))); break;
      case 'talk': html = _barHtml(_tr('status.not_rendered'), '', _button('say-film', _tr('say_to_agent'))); break;
      case 'changed': {
        const missed = _missedIn().size;
        html = _barHtml(missed ? _tr('next.not_made', { n: missed }) : step.count === null ? _tr('next.changed_some') : _tr('next.changed', { n: step.count }),
          _costText(_waiting()), go('update', _tr('update')));
        break;
      }
      default:
        html = _barHtml(_tr('next.ready', { version: _versionName(version) }), _unsavedHere() ? _unsavedHere().why : step.packing ? _tr('board.packaging') : version.duration_sec ? _seconds(version.duration_sec) : '',
          go('download', _tr('download')));
    }
    bar.hidden = !html;
    _patch(bar, 'step', html, html);
    if (model) {
      const review = _reviewOf(video);
      _mountSelect(bar, 'film-model', {
        options: [{ value: '', label: _tr('take.model_auto') }, ...review.models.map((item) => ({ value: item.id, label: item.name }))],
        value: review.route || '',
        ariaLabel: _tr('board.video_model'),
        minWidth: 180,
        onChange: (route) => _chooseFilmModel(route),
      });
    }
    bar.setAttribute('aria-busy', String(step.kind === 'making' || step.kind === 'rendering'));
    _placeNext();
  }

  /** The bar is centred under the film, as near as it fits beside the button that fits the view.
   *  Notes and the storyboard end above it, however many lines it takes. */
  function _placeNext() {
    const bar = _el('video-canvas-next');
    const stage = _stage();
    const half = bar.offsetWidth / 2;
    const middle = Math.max(half + 12, Math.min(stage.clientWidth - half - 56, _layout ? _layout.middle : stage.clientWidth / 2));
    stage.style.setProperty('--middle', `${middle}px`);
    stage.style.setProperty('--next-room', `${bar.hidden ? 12 : bar.offsetHeight + 24}px`);
  }

  // ── Header, empty board and storyboard ───────────────────────────────

  const _filmValue = (dir, videoKey) => JSON.stringify([dir, videoKey]);

  function _films() {
    return ((_data && _data.productions) || []).flatMap((production) => (production.videos.length
      ? production.videos.map((video) => ({ production, video })) : [{ production, video: null }]));
  }

  function _drawHeader() {
    const films = _films();
    const host = _el('video-canvas-production');
    // One film gives the panel its name; of several, the select names the one shown.
    _el('video-canvas-title').textContent = (films.length === 1 && films[0].video && films[0].video.label) || _tr('title');
    host.hidden = films.length < 2;
    if (films.length > 1) {
      const several = (_data.productions || []).length > 1;
      const options = films.map(({ production, video }) => {
        const name = production.name || production.dir;
        const label = video ? video.label : name;
        return { value: _filmValue(production.dir, video ? video.key : ''), label, ...(several && label !== name ? { hint: name } : {}) };
      });
      const value = _filmValue(_dir, _videoKey);
      const signature = JSON.stringify([options, value]);
      if (!_filmSelect) {
        _filmSelect = _aiSelectMount(host, { options, value, ariaLabel: _tr('production'), onChange: (picked) => { _showFilm(...JSON.parse(picked)); _render(); } });
      } else if (host.dataset.options !== signature) _filmSelect.setOptions(options, { value });
      host.dataset.options = signature;
    }
    const status = _el('video-canvas-status');
    const message = _readOnly() ? _tr('read_only') : _importing ? _tr('importing') : '';
    status.hidden = !message;
    status.innerHTML = message ? `${_icon('loader', 'ui-icon video-canvas-spin')}${_h(message)}` : '';
    _el('video-canvas-menu').hidden = !_production();
    _el('video-canvas-zoom-fit').hidden = !_production();
  }

  function _drawEmpty() {
    const empty = _el('video-canvas-empty');
    empty.hidden = !!_production();
    if (!empty.hidden) {
      _patch(empty, 'start', getLang(), `<b>${_h(_tr('empty_title'))}</b><p>${_h(_tr('empty_hint'))}</p>
        <div class="video-canvas-templates">${TEMPLATES.map((id) => _button('template', _tr(`template.${id}`), { attrs: `data-template="${id}"` })).join('')}</div>
        <div class="video-canvas-dropzone">${_icon('download')}<b>${_h(_tr('drop_title'))}</b><p>${_h(_tr('drop_hint'))}</p></div>`);
    }
  }

  const _boards = global.createVideoCanvasBoard?.({
    canvasId: 'video-canvas-storyboard',
    target: _target,
    active: _acceptsTarget,
    card: _cardOf,
    shown: _video,
    followRevisions: true,
    edit: (target, edit) => _send('videoCanvas.edit', target, { edit }),
    media: _mediaUrl,
    render: () => _render(),
    refresh: () => refresh(),
    packaging: (card) => (_videoJob(card) || {}).phase === 'package',
    readOnly: () => _readOnly() || !!_run(),
    isOpen: _isOpen,
    preview: (path) => openChatFileViewer(path, undefined, { cid: _cid, standaloneBoard: true }),
    production: _production,
    address: (text) => _addressVideoStudio(text),
    present(key, focus) {
      _render();
      if (!focus) return;
      const card = _el('video-canvas-storyboard-world').querySelector(`[data-card="${CSS.escape(key)}"]`);
      if (!card) return;
      card.scrollIntoView({ block: 'nearest' });
      (card.querySelector('.vc-scroll') || card).focus({ preventScroll: true });
    },
    cue: _seekTo,
    chat: _sayAboutCard,
    version: (card) => VM.versionToShow(card.versions, _pickedVersion.get(_filmKey(_target(), card.key))),
    locate(key, asset, scene) {
      _boards.close();
      const shown = scene ? `scene:${scene}` : (_items().find((item) => item.scene && item.scene.source === key) || { key }).key;
      if (asset) _stillShown.set(`${_dir}|${key}`, asset);
      _openNote(shown);
    },
  });

  /** The storyboard's own tools and documents, over the film. */
  function _drawStoryboard() {
    const layer = _el('video-canvas-storyboard');
    const story = _boards && _boards.story();
    layer.hidden = !story;
    const world = _el('video-canvas-storyboard-world');
    if (!story) {
      if (world.firstChild) world.innerHTML = '';
      return;
    }
    if (!world.firstChild) world.innerHTML = '<div class="vc-plan"></div>';
    const plan = world.firstChild;
    const cards = new Map([...world.querySelectorAll('.vc-review')].map((card) => [card.dataset.card, card]));
    const shown = new Set();
    _boards.renderCards(story, (key, kind) => {
      let card = cards.get(key);
      if (!card) {
        card = document.createElement('article');
        card.className = `vc-review is-${kind}`;
        card.dataset.card = key;
        card.tabIndex = -1;
        (kind === 'detail' ? world : plan).appendChild(card);
      }
      shown.add(key);
      return card;
    });
    for (const [key, card] of cards) if (!shown.has(key)) card.remove();
    layer.classList.toggle('has-detail', !!story.detail);
    _boards.observeSamples();
  }

  // ── Which film, and keeping the board up to date ─────────────────────

  function _showFilm(dir, videoKey) {
    if (dir === _dir && videoKey === _videoKey) return;
    _filmVisit += 1;
    _leaveNote();
    // A length just stepped to is this film's, whose shots can share their names with the next one's.
    _finishStep();
    if (dir !== _dir) _lifetime += 1;
    _dir = dir;
    _videoKey = videoKey;
    _allFootage = false;
    // Another film can have a shot by the same name.
    _noteKey = '';
    _page = 'main';
    _picked.clear();
    for (const node of _nodes.values()) {
      node.querySelector('video')?.pause();
      node.remove();
    }
    _nodes.clear();
  }

  /** The film on the board is gone, or none was picked yet: one waiting for the user, else the one
   *  finished last, else the first. */
  function _settleFilm() {
    const films = _films();
    if (films.some(({ production, video }) => production.dir === _dir && (video ? video.key : '') === _videoKey)) return;
    const shippedAt = ({ video }) => ((video && video.versions[video.versions.length - 1]) || {}).shipped_at || '';
    const next = films.find(({ video }) => video && _awaitsReview(video))
      || films.filter(shippedAt).sort((a, b) => shippedAt(b).localeCompare(shippedAt(a)))[0] || films[0];
    _showFilm(next ? next.production.dir : '', next && next.video ? next.video.key : '');
  }

  const _awaitsReview = (video) => !!video.board && video.board.next === 'review' && video.board.confirm !== false && !video.board.outdated;

  /** Bring the panel up to date without disturbing what the user is doing in it. */
  function _render() {
    if (!_isOpen()) {
      _drawSay();
      return;
    }
    _settleFilm();
    _changes = _readChanges();
    for (const key of _picked) if (!_items().some((item) => item.key === key)) _picked.delete(key);
    if (_noteKey && !_itemOf(_noteKey) && !_cardOf(_noteKey)) _noteKey = '';
    _panel().classList.toggle('is-read-only', _locked());
    _boards?.reconcile(_production());
    _drawHeader();
    _drawEmpty();
    _drawFilm();
    if (_layout) _settleView(true);
    _drawStoryboard();
    _drawNote();
    _drawNext();
    _drawSay();
  }

  function _scheduleLayout() {
    if (_layoutFrame) return;
    _layoutFrame = requestAnimationFrame(() => {
      _layoutFrame = 0;
      if (!_isOpen() || !_viewport().clientWidth) return;
      const mode = _layout && _layout.mode;
      _drawFilm();
      _placeNext();
      if (mode !== _layout.mode) _views.delete(_filmKey());
      _settleView(false);
    });
  }

  function refreshModelOptions() {
    _servicesRevision += 1;
    _answers.clear();
    _lastOptions.clear();
    if (_isOpen()) _render();
  }

  /** Read the work again and show it. Ends when the newest read is in, so what is asked after it
   *  stands on what is there now even when another read overtook this one. */
  async function refresh() {
    let read = _readAgain();
    _lastRead = read;
    await read;
    while (_lastRead !== read) {
      read = _lastRead;
      await read;
    }
  }

  async function _readAgain() {
    const requestedCid = _cid;
    if (!requestedCid) return;
    const seq = ++_readSeq;
    const writes = _writes;
    const busy = _lastBusy;
    _jobsHeard.clear();
    let response = null;
    try {
      response = await global.orkas.invoke('videoCanvas.read', { cid: requestedCid });
    } catch (err) {
      _failed('canvas read failed', err);
    }
    if (seq !== _readSeq || !VM.acceptsResponse(_cid, requestedCid)) return;
    if (!response || response.ok === false) return;
    // Read before a change that has since been saved, or before an Agent started or stopped. Showing
    // it would undo that on screen.
    if (writes !== _writes || busy !== _lastBusy) return void await _readAgain();
    // Compare the cards, not job progress, file timestamps or saved positions.
    // Production order follows timestamps, so normalize it before comparing.
    const signature = JSON.stringify((response.productions || [])
      .map(({ updated_at_ms, layout, revision, ...content }) => content)
      .sort((a, b) => a.dir.localeCompare(b.dir)));
    const changed = signature !== _contentSignature;
    if (_isOpen()) _hasUnseenChanges = false;
    else if (_contentSignature !== null && changed) _hasUnseenChanges = true;
    _contentSignature = signature;
    const before = new Set(_films().map(({ production, video }) => _filmValue(production.dir, video ? video.key : '')));
    _data = response;
    _lastBusy = !!response.busy;
    _forgetMade(response.productions || []);
    // Services can change in Settings, and a price with the work: what is shown is asked again behind it.
    for (const answer of _answers.values()) if (changed || answer.value.ok === false) answer.stale = true;
    for (const production of response.productions || []) {
      for (const video of production.videos) {
        const version = video.versions[video.versions.length - 1];
        if (version && video.current === true) _records.set(`${_filmKey({ cid: _cid, dir: production.dir }, video.key)}|${version.id}`, VM.filmRecord(video));
      }
    }
    // What a job said of itself since this was asked is newer than what was read.
    for (const key of [..._jobs.keys()]) if (!_jobsHeard.has(key)) _jobs.delete(key);
    for (const job of response.jobs || []) if (!_jobsHeard.has(VM.jobKey(job))) _jobs.set(VM.jobKey(job), job);
    _updateToggle();
    // Opens by itself only for a storyboard the user has to confirm.
    const reviewKey = ({ production, video }) => _filmKey({ cid: _cid, dir: production.dir }, video.key);
    const waits = response.busy ? null : _films().find((film) => film.video && _awaitsReview(film.video)
      && _reviewShown.get(reviewKey(film)) !== film.video.board.revision);
    if (waits && !(_boards && _boards.dirty(waits.video))) {
      _reviewShown.set(reviewKey(waits), waits.video.board.revision);
      _showFilm(waits.production.dir, waits.video.key);
      _setOpen(true);
    } else if (before.size && !_noteKey) {
      const made = _films().find(({ production, video }) => video && !before.has(_filmValue(production.dir, video.key)));
      if (made) _showFilm(made.production.dir, made.video.key);
    }
    _saveWordsAgain();
    _render();
  }


  function _updateToggle() {
    const toggle = _el('video-canvas-toggle');
    if (!toggle) return;
    const has = !!(_data && ((_data.productions || []).length || _data.video_studio));
    toggle.hidden = !has;
    _updateReminder();
    if (!has && _isOpen()) close();
  }

  function _updateReminder() {
    const toggle = _el('video-canvas-toggle');
    if (!toggle) return;
    const unseen = !toggle.disabled && !toggle.hidden && _hasUnseenChanges && !_isOpen();
    const dot = _el('video-canvas-update-dot');
    if (dot) dot.hidden = !unseen;
    toggle.setAttribute('aria-label', `${_tr('toggle_title')}${unseen ? ` · ${_tr('updated')}` : ''}`);
  }

  // ── Changes ──────────────────────────────────────────────────────────

  function _refusalMessage(result) {
    const key = `error.${String((result && result.code) || 'failed')}`;
    const text = _tr(key);
    return text && text !== `video_canvas.${key}` ? text : _tr('error.failed');
  }

  // Every change names the production it was made on, and is refused when that has moved on.
  // One goes at a time, so a change never conflicts with the user's own change before it.
  const _requests = new Map();
  const _productionAt = (target) => (_acceptsTarget(target)
    ? ((_data && _data.productions) || []).find((item) => item.dir === target.dir) : null);

  function _send(name, target, payload) {
    const key = `${target.cid}|${target.dir}`;
    const run = async () => {
      const production = _productionAt(target);
      // While the Agent works the files keep changing, and only card positions can be saved.
      const base = !_lastBusy && production && production.revision;
      const result = await global.orkas.invoke(name, { ...payload, cid: target.cid, dir: target.dir, ...(base ? { base_revision: base } : {}) });
      if (result && result.ok && result.production_revision) {
        _writes += 1;
        const current = _productionAt(target);
        if (current) current.revision = result.production_revision;
      }
      return result;
    };
    const turn = (_requests.get(key) || Promise.resolve()).then(run, run);
    _requests.set(key, turn);
    const done = () => { if (_requests.get(key) === turn) _requests.delete(key); };
    turn.then(done, done);
    return turn;
  }

  /** A shot finishing changes the files under the next request of the same update. Such a request
   *  is sent again on what is there now. */
  async function _sendFresh(name, target, payload) {
    let result = null;
    for (let tries = 0; tries < 3; tries += 1) {
      result = await _send(name, target, payload).catch((err) => { _failed('canvas request failed', err); return null; });
      if (!result || result.code !== 'changed' || !_acceptsTarget(target)) break;
      await refresh();
    }
    return result || { ok: false, code: 'failed' };
  }

  async function _sendEdit(edit, target) {
    const result = await _send('videoCanvas.edit', target, { edit }).catch((err) => { _failed('canvas edit failed', err); return null; })
      || { ok: false, code: 'failed' };
    return result;
  }

  async function _edit(edit, target = _target(), { quiet = [] } = {}) {
    if (!_acceptsTarget(target)) return { ok: false, code: 'not_found' };
    const result = await _sendEdit(edit, target);
    if (!_acceptsTarget(target)) return result;
    if (result.ok && result.trimmed_to_sec) uiToast(_tr('clip_trimmed', { seconds: result.trimmed_to_sec }), { variant: 'info', timeoutMs: 6000 });
    if (!result.ok && !quiet.includes(result.code)) _warn(_refusalMessage(result));
    await refresh();
    return result;
  }

  /** Save what the user changed about a new shot, and show it as saved. */
  async function _saveDraft(draft, fields, target = _target()) {
    if (!_acceptsTarget(target) || _locked()) return false;
    const result = await _send('videoCanvas.draft', target, { change: { kind: 'update', id: draft.id, ...fields } }).catch(() => null);
    if (!_acceptsTarget(target)) return false;
    if (!result || !result.ok) _warn(_refusalMessage(result));
    await refresh();
    return !!(result && result.ok);
  }

  /** A new shot's words are saved as they are typed, without redrawing the note, so they are still
   *  there when the canvas opens again. They go where they were typed, even once the user has moved
   *  on to another conversation. */
  function _saveDraftPrompt(field, target = _fieldTargets.get(field)) {
    const key = field.dataset.draftKey;
    clearTimeout((_promptSaves.get(key) || {}).timer);
    _promptSaves.delete(key);
    const turn = _sendWords(key, field, target).finally(() => { if (_savingWords.get(key) === turn) _savingWords.delete(key); });
    _savingWords.set(key, turn);
    return turn;
  }

  async function _sendWords(key, field, target) {
    if (!target) return true;
    const id = field.dataset.draft;
    const prompt = field.value;
    const shown = _acceptsTarget(target) ? _cardOf(`draft:${id}`) : null;
    if (shown && shown.prompt === prompt) {
      _unsavedWords.delete(key);
      return true;
    }
    const result = await _sendFresh('videoCanvas.draft', target, { change: { kind: 'update', id, prompt } });
    if (!result.ok) return _keepWords(key, { field, target, value: prompt, previous: field.dataset.original }, result);
    const kept = _unsavedWords.delete(key);
    // What was read last catches up without reading again.
    const current = _acceptsTarget(target) ? _cardOf(`draft:${id}`) : null;
    if (current) current.prompt = prompt;
    if (_acceptsTarget(target) && _isOpen()) {
      _drawFilm();
      _drawNext();
      if (kept) _drawNote();
    }
    return true;
  }

  /** The words a change of them would replace, as last read. */
  function _wordsNow(edit, dir) {
    const production = ((_data && _data.productions) || []).find((item) => item.dir === dir);
    if (!production) return undefined;
    if (edit.kind === 'set_fact') return (((production.product || {}).facts || []).find((fact) => fact.id === edit.fact) || {}).text;
    const video = production.videos.find((item) => item.id === edit.video);
    const scene = video && video.scenes.find((item) => item.id === edit.scene);
    if (!scene) return undefined;
    if (edit.kind === 'set_design') return (scene.design || {})[edit.field] || '';
    return edit.kind === 'set_narration' ? scene.narration : (scene.texts.find((text) => text.slot === edit.slot) || {}).value;
  }

  /** Save the words of a field the user left. `once` is for words that are tried again by themselves. */
  function _saveWords(key, words, once = false) {
    const before = _savingWords.get(key);
    const turn = _sendTyped(key, words, once, before).finally(() => { if (_savingWords.get(key) === turn) _savingWords.delete(key); });
    _savingWords.set(key, turn);
    return turn;
  }

  async function _sendTyped(key, { edit, value, previous, target, field }, once, before) {
    // Typed on while the words before them were being saved: these then replace those.
    if (before && await before) previous = (_drafts.get(key) || {}).original ?? _wordsNow(edit, target.dir) ?? previous;
    let result;
    let now = previous;
    for (let tries = once ? 2 : 0; tries < 3; tries += 1) {
      result = await _sendEdit('previous' in edit ? { ...edit, previous } : edit, target);
      if (once || result.code !== 'changed' || !_acceptsTarget(target)) break;
      // Something else changed, or these words did. Only the first is the canvas's to settle.
      await refresh();
      now = _wordsNow(edit, target.dir);
      if (now !== previous) break;
    }
    if (!result.ok) {
      const gone = now === undefined;
      return _keepWords(key, { field, target, value, edit, previous: gone ? previous : now, conflict: !gone && now !== previous }, gone ? { code: 'not_found' } : result);
    }
    _unsavedWords.delete(key);
    const draft = _drafts.get(key);
    if (draft && draft.value === value) _drafts.delete(key);
    else if (draft) draft.original = value;
    if (!_acceptsTarget(target)) return true;
    // Input can start a new draft before the pending refresh repaints the field.
    const current = field.isConnected ? field : _noteEl()?.querySelector(`[data-draft-key="${CSS.escape(key)}"]`);
    if (current) current.dataset.original = value;
    await refresh();
    // Its picture no longer follows its words, so it is made again. An update waits for this.
    const item = edit.kind === 'set_design' && _acceptsTarget(target) && (_video() || {}).id === edit.video ? _itemOf(`scene:${edit.scene}`) : null;
    if (item) _changeRemake(item, { was: { [edit.field]: previous, ...(_remakeOf(item) || {}).was } });
    return true;
  }

  /** Words that were not saved: said once, and again only when the reason is another. */
  function _keepWords(key, words, { code }) {
    const { target, value, edit, conflict } = words;
    const reason = String(code || 'failed');
    if (!conflict) _log.warn('words not saved', { code: reason });
    // The shot is gone, or was made meanwhile. An empty field that is refused has nothing to keep.
    if (reason === 'not_found' || (edit && WORDS_REFUSED.has(reason) && !value.trim())) {
      _unsavedWords.delete(key);
      if (!edit) return true;
      _drafts.delete(key);
      if (_acceptsTarget(target)) {
        _warn(_refusalMessage({ code: reason }));
        if (words.field && words.field.isConnected) words.field.value = words.previous;
      }
      return true;
    }
    // The user has left the task, and the answer does not say whether they arrived.
    if (!edit && reason === 'changed' && !_acceptsTarget(target)) return false;
    const before = _unsavedWords.get(key);
    const kept = { ...words, refused: !!edit && WORDS_REFUSED.has(reason), tried: _wordTries += 1, told: before ? before.told : 0 };
    kept.why = conflict ? _tr('words_changed') : !edit && value.length > MAX_WORDS ? _tr('words_too_long', { n: _number(MAX_WORDS) })
      : ['failed', 'network', 'changed'].includes(reason) ? _tr('words_unsaved') : _refusalMessage({ code: reason });
    _unsavedWords.set(key, kept);
    // Shown again wherever the field is drawn next, also after going to another task and back. Words
    // changed elsewhere are what the user then saves these over.
    _drafts.set(key, { value: (_drafts.get(key) || {}).value ?? value, original: words.previous });
    if (!before || before.why !== kept.why) {
      kept.told = kept.tried;
      _warn(kept.why, 8000);
    }
    if (_acceptsTarget(target) && _isOpen()) {
      _drawNext();
      _drawNote();
    }
    return false;
  }

  const _unsavedOf = (draft) => _unsavedWords.get(`draft-prompt:${_cid}|${_dir}|${draft.id}`);
  /** Words of the film on screen that are not saved, a new shot's only when the shot is in it. */
  function _unsavedHere() {
    if (!_unsavedWords.size) return null;
    const waiting = new Set(_waiting().filter((entry) => entry.draft).map((entry) => _unsavedOf(entry.draft)));
    const video = _video();
    return [..._unsavedWords.values()].find((kept) => (kept.edit
      ? kept.target.cid === _cid && kept.target.dir === _dir && (!kept.edit.video || kept.edit.video === (video && video.id)) : waiting.has(kept))) || null;
  }

  /** The work was read, so what could not be saved before is tried again. */
  function _saveWordsAgain() {
    for (const [key, kept] of [..._unsavedWords]) {
      const { field, target, edit, value } = kept;
      if (target.cid !== _cid || _promptSaves.has(key) || _savingWords.has(key)) continue;
      const here = { ..._target(), dir: target.dir };
      if (edit) {
        const now = _wordsNow(edit, target.dir);
        if (now === undefined || now === value) {
          _unsavedWords.delete(key);
          if ((_drafts.get(key) || {}).value === value) _drafts.delete(key);
        } else if (kept.conflict || kept.refused || _readOnly() || (document.activeElement && document.activeElement.dataset.draftKey === key)) continue;
        else if (now === kept.previous) _saveWords(key, { ...kept, target: here }, true);
        else _keepWords(key, { ...kept, target: here, previous: now, conflict: true }, { code: 'changed' });
        continue;
      }
      const production = ((_data && _data.productions) || []).find((item) => item.dir === target.dir);
      const draft = production && (production.drafts || []).find((item) => item.id === field.dataset.draft);
      if (!draft || draft.prompt === field.value) _unsavedWords.delete(key);
      else if (field.value.length <= MAX_WORDS) _saveDraftPrompt(field, here);
    }
  }

  /** Save where the new shots stand. They show there at once, and go back when that cannot be saved. */
  async function _saveLayout(target = _target()) {
    const production = _production();
    if (!production) return false;
    const drafts = new Set((production.drafts || []).map((draft) => draft.id));
    for (const key of Object.keys(production.layout)) {
      if (key.startsWith('film:') && !drafts.has(key.slice(key.lastIndexOf(':') + 1))) delete production.layout[key];
    }
    const cards = { ...production.layout };
    const turn = _layoutTurn += 1;
    const result = await _send('videoCanvas.layout', target, { cards }).catch(() => null);
    if (result && result.ok !== false) {
      _stored.set(production, cards);
      return true;
    }
    _log.warn('canvas layout not saved', { code: String((result && result.code) || 'failed') });
    // The places are saved all at once, so a later save has these too.
    if (turn !== _layoutTurn) return true;
    production.layout = { ..._stored.get(production) };
    if (!_acceptsTarget(target)) return false;
    _warn(_tr('place_unsaved'), 8000);
    if (result && result.code === 'changed') await refresh();
    return false;
  }

  /** Shots can be put in, taken out and moved once the film has its timeline. */
  const _canPlace = () => !!(_video() && _video().id && _video().scenes.length) && !_locked();

  /** Keep the film's new shots where they stand among the others. */
  async function _saveSlots(keys, video = _video()) {
    const production = _production();
    if (!_stored.has(production)) _stored.set(production, { ...production.layout });
    let moved = false;
    for (const draft of production.drafts || []) {
      const slot = VM.filmSlotKey(video.id, draft.id);
      const at = keys.indexOf(draft.key);
      if (at < 0 ? !production.layout[slot] : (production.layout[slot] || {}).x === at) continue;
      if (at < 0) delete production.layout[slot];
      else production.layout[slot] = { x: at, y: 0 };
      moved = true;
    }
    return !moved || _saveLayout();
  }

  /** Put the film in this order. It shows at once, is saved behind that, and goes back to what is
   *  stored when it cannot be. */
  async function _arrange(keys, video = _video()) {
    const target = _target();
    const order = keys.filter((key) => key.startsWith('scene:')).map((key) => key.slice('scene:'.length));
    const now = video.scenes.map((scene) => scene.id);
    const reordered = order.length === now.length && order.join('|') !== now.join('|');
    if (reordered) {
      if (!_stored.has(video)) _stored.set(video, video.scenes);
      video.scenes = order.map((id) => video.scenes.find((scene) => scene.id === id));
    }
    const { scenes } = video;
    const slots = _saveSlots(keys, video);
    _render();
    if (await slots) {
      if (!reordered || !_acceptsTarget(target)) return;
      if ((await _edit({ kind: 'reorder', video: video.id, order }, target)).ok) {
        _stored.set(video, scenes);
        return;
      }
    }
    // Moved again meanwhile: that change is on its way, and has this one in it.
    if (reordered && video.scenes === scenes) video.scenes = _stored.get(video);
    if (_acceptsTarget(target)) _render();
  }

  /** The film a change was made in, as last read. Another film of the work can be on the board by now. */
  const _filmOf = (target, id) => ((_productionAt(target) || {}).videos || []).find((video) => video.id === id) || null;

  /** A change that adds one scene, which then stands at `index`, or where it was before. */
  async function _insert(edit, index) {
    const target = _target();
    const before = new Set(_video().scenes.map((scene) => scene.id));
    const keys = _items().map((item) => item.key);
    if (!(await _edit(edit, target)).ok) return '';
    const video = _filmOf(target, edit.video);
    const added = video && video.scenes.find((scene) => !before.has(scene.id));
    if (!added) return '';
    const key = `scene:${added.id}`;
    if (index !== undefined) await _arrange([...keys.slice(0, index), key, ...keys.slice(index)], video);
    return key;
  }

  /** Shots on their way into the film or out of it. The board shows the change once the film has
   *  been read again. Until then the shot waits where it is: put in again, it would be there twice. */
  const _moving = new Set();
  const _isMoving = (item) => _moving.has(`${_filmKey()}|${item.key}`);
  async function _move(item, work) {
    const key = `${_filmKey()}|${item.key}`;
    if (_moving.has(key)) return;
    _moving.add(key);
    _render();
    try {
      await work();
    } finally {
      _moving.delete(key);
      _render();
    }
  }

  /** Into the film: a scene taken out goes back as it was, and a generated clip or new shot joins it. */
  async function _putIn(item, index) {
    if (!_canPlace()) return;
    const at = index === undefined ? _items().length : index;
    const film = _filmKey();
    let key = '';
    if (item.kind === 'draft') {
      key = item.key;
      await _arrange(_items().map((entry) => entry.key).toSpliced(at, 0, key));
    } else {
      await _move(item, async () => {
        key = await (item.kind === 'removed'
          ? _insert({ kind: 'restore_scene', video: _video().id, removed: item.id }, index)
          : _insert({ kind: 'add_scene', video: _video().id, asset: _stillOf(item.card).asset_id }, at));
      });
    }
    if (key && _filmKey() === film) _openNote(key);
  }

  /** Out of the film, and kept beside it to put back unless it is deleted. */
  async function _takeOut(item, keep = true) {
    if (!_canPlace()) return;
    const keys = _items().map((entry) => entry.key).filter((key) => key !== item.key);
    if (_noteKey === item.key) _closeNote();
    if (item.kind === 'draft') return _arrange(keys);
    const target = _target();
    const edit = { kind: 'remove_scene', video: _video().id, scene: item.id, ...(keep ? { frame: _showsFrame(item.scene) } : { keep: false }) };
    await _move(item, async () => {
      const video = (await _edit(edit, target)).ok && _filmOf(target, edit.video);
      if (video) await _saveSlots(keys, video);
    });
  }

  /** Gone for good, where a shot taken out can go back, so it asks first. */
  async function _deleteShot(item) {
    const target = _target();
    const film = _filmKey();
    if (!await uiConfirmDanger({
      message: _tr('delete_shot_confirm'), dangerLabel: t('common.delete'), cancelLabel: t('common.cancel'),
    }) || !_acceptsTarget(target) || _filmKey() !== film) return;
    if (item.kind === 'scene') return _takeOut(item, false);
    if (_noteKey === item.key) _closeNote();
    await _move(item, () => _edit({ kind: 'forget_scene', video: _video().id, removed: item.id }, target));
  }

  function _nudge(item, delta) {
    const next = VM.moveInOrder(_items().map((entry) => entry.key), item.key, delta);
    return next ? _arrange(next) : undefined;
  }

  /** The ratio a new shot takes when the production's films are not all one shape. */
  function _ratioName() {
    const shape = Math.log(_filmRatio());
    const far = (ratio) => { const [width, height] = ratio.split(':').map(Number); return Math.abs(Math.log(width / height) - shape); };
    return ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].sort((a, b) => far(a) - far(b))[0];
  }

  /** A new shot, empty or made from footage. One for a film waits in it for the next update. The next
   *  can be added once this one has its place. */
  async function _addShot(type = 'video', source = null) {
    const target = _target();
    const here = `${target.cid}|${target.dir}`;
    const film = _filmKey();
    if (_adding.has(here)) return;
    _adding.add(here);
    _render();
    let key;
    try {
      key = await _createShot(type, source, target);
    } finally {
      _adding.delete(here);
      _render();
    }
    if (key && _acceptsTarget(target) && _filmKey() === film) _openNote(key, { focus: true });
  }

  async function _createShot(type, source, target) {
    const video = _video();
    const joins = type === 'video' && _canPlace();
    const ratio = _ratioName();
    const result = await _send('videoCanvas.draft', target, {
      change: { kind: 'create', type, inputs: source ? [source.asset_id] : [], at: { x: 0, y: 0 } },
    }).catch(() => null);
    if (!_acceptsTarget(target)) return '';
    if (!result || !result.ok) {
      _warn(_refusalMessage(result));
      return '';
    }
    const shapes = new Set(_production().videos.filter((item) => item.width).map((item) => (item.width / item.height).toFixed(2)));
    if (type === 'video' && shapes.size > 1) await _send('videoCanvas.draft', target, { change: { kind: 'update', id: result.id, ratio } }).catch(() => null);
    await refresh();
    if (!_acceptsTarget(target)) return '';
    const key = `draft:${result.id}`;
    const film = joins && _filmOf(target, video.id);
    if (film) await _arrange([...VM.filmShots(_production(), film).map((item) => item.key).filter((item) => item !== key), key], film);
    return key;
  }

  /** Nothing was paid for a new shot yet, so it goes without asking. */
  async function _removeDraft(draft, target = _target()) {
    const result = await _send('videoCanvas.draft', target, { change: { kind: 'remove', id: draft.id } }).catch(() => null);
    if (!_acceptsTarget(target)) return;
    if (!result || !result.ok) _warn(_refusalMessage(result));
    if (_noteKey === draft.key) _closeNote();
    for (const kept of [_drafts, _unsavedWords]) kept.delete(`draft-prompt:${target.cid}|${target.dir}|${draft.id}`);
    await refresh();
  }

  /** The user's own picture in a shot's place. What waited to be made again for the one it had goes with it. */
  async function _showInstead(item, asset, target = _target()) {
    if (!_acceptsTarget(target)) return;
    const made = VM.takeOf(_production(), item);
    if ((await _edit({ kind: 'swap_clip', asset, video: _video().id, scene: item.id }, target)).ok && made && _acceptsTarget(target)) _forgetChange(made.take);
  }

  // Changing a length in steps saves once, when the user stops.
  function _stepLength(direction) {
    const item = _itemOf(_noteKey);
    if (!item || _readOnlyItem(item)) return;
    const maker = _makerOf(item);
    const means = _lengthOf(item, maker);
    const now = _secondsOf(item);
    let seconds;
    if (means === 'choices') {
      const lengths = _lengthsOf(maker);
      seconds = direction > 0 ? lengths.find((value) => value > now) : lengths.findLast((value) => value < now);
    } else if (means) seconds = direction > 0 ? Math.floor(now * 2 + 1e-6) / 2 + 0.5 : Math.ceil(now * 2 - 1e-6) / 2 - 0.5;
    if (!(seconds > 0)) return;
    if (_step) clearTimeout(_step.timer);
    _step = { key: item.key, film: _filmKey(), target: _target(), means, seconds, timer: setTimeout(_finishStep, SAVE_AFTER_STEPS_MS) };
    _render();
  }

  async function _finishStep() {
    const step = _step;
    if (!step || step.saving) return;
    step.saving = true;
    clearTimeout(step.timer);
    try {
      const item = _acceptsTarget(step.target) ? _itemOf(step.key) : null;
      if (item) await _saveLength(item, step);
    } finally {
      if (_step === step) {
        _step = null;
        _render();
      }
    }
  }

  /** A finished shot cut to a length it has needs no longer one made. */
  function _forgetLength(take) {
    const pending = take && _pendingOf(take);
    if (pending && pending.length) _change(take, { length: 0 });
  }

  async function _saveLength(item, step) {
    const { means, seconds, target } = step;
    const video = _video();
    if (means === 'choices') return _saveDraft(item.draft, { duration: seconds }, target);
    if (means === 'board') {
      const { board } = video;
      return _edit({ kind: 'revise_board', video: video.id, patch: { op: 'revise', base: board.revision, changes: [], timings: [{ id: item.id, frames: Math.round(seconds * board.fps) }] } }, target);
    }
    const { trim } = item.scene;
    const made = VM.takeOf(_production(), item);
    const again = made && made.take.redoable ? made.take : null;
    const filmed = made && made.take.params && made.take.params.duration > 0 ? made.take.params.duration : Infinity;
    // Longer than what was filmed: it has to be made again, at the next update.
    const remake = () => { if (_step === step) _step = null; _change(again, { length: seconds }); };
    if (again && trim.start + seconds > filmed + 0.001) return remake();
    _forgetLength(again);
    const result = await _edit({ kind: 'trim_clip', video: video.id, scene: item.id, clip: trim.clip, start: trim.start, end: trim.start + seconds }, target, { quiet: ['invalid'] });
    if (result.code !== 'invalid' || !_acceptsTarget(target)) return undefined;
    if (again) return remake();
    return _warn(_tr('clip_end'));
  }

  /** What is typed or stepped to is saved before anything is made from it. When words cannot be, this
   *  says why and answers false: nothing is made from the words before them. */
  async function _settle(target) {
    const since = _wordTries;
    const film = (_video() || {}).id;
    const unsaved = () => [..._unsavedWords].filter(([, kept]) => kept.target.cid === target.cid && kept.target.dir === target.dir
      && (!kept.edit || !kept.edit.video || kept.edit.video === film));
    _leaveNote();
    await _finishStep();
    for (const { field } of [..._promptSaves.values()]) _saveDraftPrompt(field);
    await Promise.all(_savingWords.values());
    await Promise.all(unsaved().filter(([, kept]) => kept.tried <= since && !kept.conflict && !kept.refused)
      .map(([key, kept]) => (kept.edit ? _saveWords(key, { ...kept, target }) : _saveDraftPrompt(kept.field))));
    await (_requests.get(`${target.cid}|${target.dir}`) || Promise.resolve()).catch(() => {});
    const left = unsaved().map(([, kept]) => kept);
    if (left.length && !left.some((kept) => kept.told > since)) _warn(left[0].why, 8000);
    return !left.length;
  }

  function _leaveNote() {
    const note = _noteEl();
    if (note && note.contains(document.activeElement)) document.activeElement.blur();
  }


  /** A field's words go to the file when the user leaves it. */
  function _commit(field) {
    // A finished shot's words wait for its update; a new shot's are saved as they are typed.
    if (field.dataset.commit === 'prompt') return;
    if (field.dataset.commit === 'draft') {
      _saveDraftPrompt(field);
      return;
    }
    const target = _fieldTargets.get(field);
    if (!_acceptsTarget(target)) return;
    const { draftKey, original, scene, slot, fact } = field.dataset;
    const { value } = field;
    // Typed back while other words were being saved: these still have to replace those.
    if (value === original && !_savingWords.has(draftKey)) {
      _forgetWords(draftKey);
      return;
    }
    const previous = (_drafts.get(draftKey) || {}).original ?? original;
    const base = { video: _video() && _video().id, scene, previous, value };
    const edit = {
      fact: { kind: 'set_fact', fact, text: value },
      design: { kind: 'set_design', ...base, field: slot },
      narration: { kind: 'set_narration', ...base },
      text: { kind: 'set_text', ...base, slot },
    }[field.dataset.commit];
    _saveWords(draftKey, { field, edit, value, previous, target });
  }

  /** The field shows what is stored again, and nothing of it waits to be saved. */
  function _forgetWords(key) {
    _drafts.delete(key);
    if (_unsavedWords.delete(key)) _drawNext();
  }

  // ── Making shots and the film ────────────────────────────────────────

  function _addressVideoStudio(text) {
    return typeof global.applyRecipientPrefix === 'function'
      ? global.applyRecipientPrefix(text, 'conversation', { recipientSnapshot: VIDEO_STUDIO_RECIPIENT })
      : `@${VIDEO_STUDIO_RECIPIENT.name} ${text}`;
  }

  async function _tellVideoStudio(cid, text) {
    const result = typeof global.sendInConversation === 'function'
      ? await global.sendInConversation(cid, _addressVideoStudio(text), undefined, { source_view: 'video_canvas' }).catch((err) => { _failed('canvas message not sent', err); return null; })
      : null;
    return !!result && (result.started !== false || result.queued === true);
  }

  /** Wait for a shot's job to end. Its event can arrive before the request that started it returns. */
  function _waitJob(target, job, quiet) {
    const key = `${target.cid}|${VM.jobKey({ dir: target.dir, ...job })}`;
    let end;
    const done = new Promise((resolve) => { end = resolve; });
    _jobWaits.set(key, { end, quiet });
    return { done, cancel: () => _jobWaits.delete(key) };
  }

  /** Make one shot after configured service preflight. */
  async function _makeOne(target, { take, card, pending, draft }, quiet) {
    const wait = _waitJob(target, draft ? { kind: 'new_shot', shot: draft.key } : { kind: 'redo', shot: card.key }, quiet);
    let result;
    if (draft) result = await _sendFresh('videoCanvas.generateDraft', target, { id: draft.id });
    else {
      const ask = _redoAsk(take, pending);
      result = ask ? await _sendFresh('videoCanvas.redo', target, { ...ask, prompt: pending && pending.prompt !== undefined ? pending.prompt : take.prompt || '' })
        : { ok: false, code: 'failed' };
    }
    if (!result.ok) {
      wait.cancel();
      return result;
    }
    const event = await wait.done;
    if (event.status !== 'done') return { ok: false, code: event.code };
    if (!draft) {
      // The words, footage and settings went with the request, and the new result carries them.
      _pendingMap(target.cid).delete(_pendingKey(take, target.dir));
      _drafts.delete(`prompt:${target.cid}|${target.dir}|${take.asset_id}`);
      _savePending(target.cid);
    }
    return { ok: true, event };
  }

  /** The film as it is on disk, for a change to it that the user may no longer be looking at. */
  async function _readVideo(target, videoId) {
    if (_acceptsTarget(target)) await refresh();
    const data = _acceptsTarget(target) ? _data : await global.orkas.invoke('videoCanvas.read', { cid: target.cid }).catch(() => null);
    const production = ((data && data.productions) || []).find((item) => item.dir === target.dir);
    return ((production && production.videos) || []).find((item) => item.id === videoId) || null;
  }

  const _editFor = (target, edit) => _sendFresh('videoCanvas.edit', target, { edit });

  /** Put what was made where it goes: at its new length, or into the film at its place. Gives back
   *  the refusal when it could not go there; what was made is kept either way. */
  async function _placeMade(target, run, { item, pending, draft }, event) {
    const { video, order } = run;
    if (!draft) {
      const used = event.swapped ? null : await _editFor(target, { kind: 'use_result', asset: event.asset_id });
      if (used && !used.ok) return used;
      if (!pending.length) return null;
      const scene = ((await _readVideo(target, video)) || { scenes: [] }).scenes.find((entry) => entry.asset_id === event.asset_id && entry.id === item.id);
      if (scene && scene.trim) await _editFor(target, { kind: 'trim_clip', video, scene: scene.id, clip: scene.trim.clip, start: 0, end: pending.length });
      return null;
    }
    const at = order.findIndex((entry) => entry.key === draft.key);
    const after = order.slice(0, at).findLast((entry) => entry.id);
    const before = new Set(((await _readVideo(target, video)) || { scenes: [] }).scenes.map((scene) => scene.id));
    const placed = await _editFor(target, { kind: 'add_scene', video, asset: event.asset_id, ...(after ? { after: after.id } : {}) });
    if (!placed.ok) return placed;
    const scenes = ((await _readVideo(target, video)) || { scenes: [] }).scenes.map((scene) => scene.id);
    const id = scenes.find((scene) => !before.has(scene));
    if (!id) return null;
    order[at].id = id;
    if (!after) await _editFor(target, { kind: 'reorder', video, order: [id, ...scenes.filter((scene) => scene !== id)] });
    return null;
  }

  /** Update the film: make what waits, a few shots at a time, then put a new version together. One
   *  confirmed update does it all. A shot that could not be made keeps its
   *  picture and goes on waiting, and the rest go in. New shots left to VideoStudio go to it once
   *  the others are in, and it puts the version together. */
  async function _update() {
    const target = _target();
    const filmKey = _filmKey();
    if (_making.has(filmKey) || _runs.has(filmKey)) return;
    _making.add(filmKey);
    try {
      const shown = VM.generationCheck(_waiting().filter((entry) => !_byAgent(entry)).map((entry) => _priceOf(entry)));
      if (!await _settle(target)) return;
      await refresh();
      if (!_acceptsTarget(target) || _filmKey() !== filmKey || _locked()) return;
      const video = _video();
      const step = _nextStep();
      if (!['first', 'changed', 'failed'].includes(step.kind)) {
        if (step.kind === 'ready') uiToast(_tr('up_to_date'), { variant: 'info' });
        return;
      }
      const waiting = _waiting();
      const empty = waiting.find(_saysNothing);
      if (empty) {
        _openNote(empty.item.key, { focus: true });
        return void _warn(_tr('take.prompt_empty'));
      }
      const quotes = new Map(await Promise.all(waiting.map(async (entry) => [entry, await _freshPriceOf(entry)])));
      if (!_acceptsTarget(target)) return;
      const told = waiting.filter(_byAgent);
      const toMake = waiting.filter((entry) => !told.includes(entry));
      if (toMake.length) {
        const check = VM.generationCheck(toMake.map((entry) => quotes.get(entry)));
        _render();
        if (!check || !check.ok) return void _warn(_refusalMessage(check));
        if (!shown || !shown.ok || shown.newRequests !== check.newRequests) return void _warn(_tr('next.price_changed'));
        if (check.newRequests && !await uiConfirm({
          message: _tr('new_shot.confirm_own_key'), okLabel: _tr('take.generate'),
        })) return;
        if (!_acceptsTarget(target) || _filmKey() !== filmKey || _locked()) return;
      }
      const others = _changes.count === null || _changes.count > toMake.length || step.kind !== 'changed';
      const run = {
        video: video.id, done: 0, total: toMake.length, stopped: false, refused: [], told, production: _production(),
        order: _items().map((item) => ({ key: item.key, id: item.kind === 'draft' ? '' : item.id })),
      };
      _notMade.delete(filmKey);
      _runs.set(filmKey, run);
      _closeNote();
      const missed = await _makeAll(target, run, toMake);
      if (missed.size) _notMade.set(filmKey, missed);
      const made = toMake.length - missed.size - run.refused.length;
      if (!run.stopped && (made || (others && !(toMake.length && step.kind === 'first')))) await _putTogether(target, run.video);
      else if (missed.size && _acceptsTarget(target)) _warn(_tr('next.not_made', { n: missed.size }));
      if (run.refused.length && _acceptsTarget(target)) _warn(`${_tr('next.not_placed')} ${_refusalMessage(run.refused[0])}`, 8000);
    } finally {
      _runs.delete(filmKey);
      _making.delete(filmKey);
      if (_acceptsTarget(target)) await refresh();
    }
  }

  async function _makeAll(target, run, waiting) {
    const missed = new Map();
    // Two results of one shot are made one after the other: a shot has one job at a time.
    const queues = [...waiting.reduce((map, entry) => map.set(entry.draft ? entry.draft.key : entry.card.key,
      [...(map.get(entry.draft ? entry.draft.key : entry.card.key) || []), entry]), new Map()).values()];
    let placing = Promise.resolve();
    const work = async () => {
      for (let queue = queues.shift(); queue; queue = queues.shift()) {
        for (const entry of queue) {
          const result = run.stopped ? null : await _makeOne(target, entry, true);
          if (result && result.ok) {
            placing = placing.then(() => _placeMade(target, run, entry, result.event))
              .catch((err) => (_failed('canvas shot not placed', err), { code: 'failed' }))
              .then((refused) => { if (refused) run.refused.push(refused); });
            await placing;
            run.done += 1;
          } else if (result) {
            missed.set(entry.item.key, result.code);
            if (result.code === 'busy') {
              run.stopped = true;
              if (_acceptsTarget(target)) _warn(_refusalMessage(result));
            }
          }
          if (_acceptsTarget(target)) _render();
        }
      }
    };
    await Promise.all(Array.from({ length: MADE_AT_ONCE }, work));
    return missed;
  }

  /** The product's words, narration and voice reach a film through the Agent, which says them in the
   *  film's own way; anything else the app puts together by itself. */
  async function _putTogether(target, videoId) {
    const run = _runs.get(_filmKey(target, `video:${videoId}`));
    if (run) run.putting = true;
    const video = await _readVideo(target, videoId);
    if (run?.stopped) return;
    const message = video && VM.agentUpdateMessage(video, t, run ? VM.agentShots(run.told, run.order, run.production, video) : []);
    if (message) {
      const ok = await _tellVideoStudio(target.cid, message);
      if (ok && run) _asked(target, video, run.told);
      if (!ok && _acceptsTarget(target)) _warn(_tr('error.failed'));
      return;
    }
    _pickedVersion.delete(_filmKey(target, `video:${videoId}`));
    const result = await _sendFresh('videoCanvas.render', target, { video: videoId });
    // Stop can arrive while the host is still checking the timeline, before there is a job to stop.
    if (run?.stopped && result.ok && !result.unchanged) {
      return global.orkas.invoke('videoCanvas.stopRender', { cid: target.cid, dir: target.dir, video: videoId });
    }
    if (!_acceptsTarget(target)) return;
    if (!result.ok) _warn(_refusalMessage(result));
    else if (result.unchanged) uiToast(_tr('up_to_date'), { variant: 'info' });
  }

  /** Make the picture the note shows now, using the service it shows: a still, a clip beside the
   *  film, or one paid for before that never came back. */
  async function _makeNow() {
    const target = _target();
    const maker = _currentMaker();
    if (!maker) return;
    const key = _makingKey(maker);
    if (_making.has(key)) return;
    const shown = _priceOf(maker);
    _making.add(key);
    _drawNote();
    try {
      if (maker.draft && !await _settle(target)) return;
      if (!_acceptsTarget(target)) return;
      const words = maker.draft ? (_cardOf(maker.draft.key) || maker.draft).prompt : (maker.pending && maker.pending.prompt) ?? maker.take.prompt;
      if (!String(words || '').trim()) return void _warn(_tr('take.prompt_empty'));
      const quote = await _freshPriceOf(maker);
      if (!_acceptsTarget(target)) return;
      if (!quote || quote.ok === false) return void _warn(_refusalMessage(quote));
      if (!quote.sufficient) return void _warn(_tr('error.route_unavailable'), 8000);
      if (!shown || shown.own_key !== quote.own_key || shown.resume !== quote.resume) return void _warn(_tr('next.price_changed'));
      const message = maker.draft ? _tr('new_shot.confirm_own_key') : _tr('take.confirm_own_key', {
        where: _tr(maker.card.results.some((take) => take.used_in > 0) ? 'take.goes_into_videos' : 'take.stays_on_card'),
      });
      if (!quote.resume && !await uiConfirm({ message, okLabel: _tr('take.generate') })) return;
      if (!_acceptsTarget(target)) return;
      const result = await _makeOne(target, maker, false);
      if (!result.ok && result.code && _acceptsTarget(target) && !_isJobFailure(result)) {
        _warn(_refusalMessage(result), 8000);
      }
    } finally {
      _making.delete(key);
      if (_acceptsTarget(target)) {
        _drawNote();
        // A new shot's open note is its clip's once that is read, and closes if drawn before then.
        await refresh();
      }
    }
  }

  /** A job that ran and failed says so on its card. */
  const _isJobFailure = (result) => String(result.code || '').startsWith('E_');

  function _currentMaker(key = _noteKey) {
    const item = _itemOf(key);
    const card = item ? null : _cardOf(key);
    return item ? _makerOf(item) : card && card.results ? _makerOf(null, card) : null;
  }

  // ── Confirming a storyboard ──────────────────────────────────────────

  const _reviewOf = (video) => {
    const review = _ask('videoCanvas.review', { video: video.id, revision: video.board.revision, action: 'models' });
    const picked = _reviewRoutes.get(_filmKey());
    return review && review.ok && picked !== undefined && (picked === '' || review.models.some((model) => model.id === picked))
      ? { ...review, route: picked } : review;
  };

  async function _chooseFilmModel(route) {
    const target = _target();
    const video = _video();
    const key = _filmKey();
    _reviewRoutes.set(key, route);
    const result = await global.orkas.invoke('videoCanvas.review', {
      cid: target.cid, dir: target.dir, video: video.id, revision: video.board.revision, action: 'select', route,
    }).catch(() => null);
    if (result && result.ok) return;
    _reviewRoutes.delete(key);
    if (!_acceptsTarget(target)) return;
    _warn(_tr('board.stale'));
    await refresh();
  }

  /** The storyboard as it stands, with the model picked for its film, handed to VideoStudio. */
  async function _confirm() {
    const target = _target();
    const key = _filmKey();
    if (_askingAgent.has(key)) return;
    const film = _video();
    if (!film?.board) return;
    const picked = _reviewOf(film);
    if (!picked?.ok) return;
    const visit = _filmVisit;
    const video = film.id;
    const revision = film.board.revision;
    const route = picked.route || '';
    // Leaving and coming back to the same cut still cancels an unsent click.
    const current = () => _acceptsTarget(target) && visit === _filmVisit && _video()?.id === video;
    _askingAgent.add(key);
    _drawNext();
    try {
      if (!await _settle(target) || !current()) return;
      await refresh();
      if (!current() || _nextStep().kind !== 'confirm') return;
      const { board } = _video();
      if (board.revision !== revision) return void _warn(_tr('board.stale'));
      const about = { video, revision, action: 'models' };
      const checked = await _fetch(_answerKey('videoCanvas.review', about), 'videoCanvas.review', about);
      if (!current() || _nextStep().kind !== 'confirm') return;
      if (_video().board.revision !== revision) return void _warn(_tr('board.stale'));
      const review = _reviewOf(_video());
      if (!checked?.ok || !review?.ok || (review.route || '') !== route) return void _warn(_tr('board.stale'));
      const answer = await global.orkas.invoke('videoCanvas.review', {
        cid: target.cid, dir: target.dir, video, revision, action: 'approve', route,
      }).catch(() => null);
      if (!answer || !answer.ok) {
        if (!_acceptsTarget(target)) return;
        _warn(_tr('board.stale'));
        await refresh();
        return;
      }
      if (!await _tellVideoStudio(target.cid, _tr('board.approve', { name: board.title, n: board.number })) && _acceptsTarget(target)) _warn(_tr('error.failed'));
    } finally {
      _askingAgent.delete(key);
      if (target.cid === _cid) _drawNext();
    }
  }

  async function _resolveDelivery(decision) {
    const target = _target();
    const video = _video();
    const review = video && (_videoJob(video) || {}).review;
    if (!review || _readOnly()) return;
    // Either answer is the answer: the other one pressed right after it is not a second.
    await _once(`review:${review.id}`, async () => {
      const result = await global.orkas.invoke('videoCanvas.resolveDelivery', {
        cid: target.cid, dir: target.dir, video: video.id, reviewId: review.id, decision,
      }).catch(() => null);
      if (!_acceptsTarget(target)) return;
      if (!result || !result.ok) _warn(_refusalMessage(result));
      await refresh();
    });
  }

  // ── Menus and buttons ────────────────────────────────────────────────

  function _anchorEvent(button) {
    const rect = button.getBoundingClientRect();
    return { clientX: rect.left, clientY: rect.bottom + 4 };
  }

  /** A menu whose choices still belong to what was on the board when it opened. */
  function _openMenu(event, items, options) {
    const target = _target();
    showContextMenu(event, items.map((item) => ({ ...item, onClick: () => (_acceptsTarget(target) ? item.onClick() : undefined) })), options);
  }

  function _openMedia(path, title, part) {
    _quiet();
    if (path && typeof openChatFileViewer === 'function') openChatFileViewer(path, title, { cid: _cid, autoplay: true, ...part });
  }

  /** A shot at its full size: what its card plays, else its own picture or what stands for it. */
  function _openShot(item) {
    if (_pictureOut(item)) return;
    const clip = _clipOf(item);
    const picture = _pictureOf(item);
    const own = item.scene || item.removed || {};
    if (clip) _openMedia(clip.path, _titleOf(item) || undefined, Number.isFinite(clip.to) ? { startTime: clip.from, endTime: clip.to } : {});
    else _openMedia(own.media_path || (picture && picture.path));
  }

  const _saveCopy = (file, name) => _once(`save:${file}`, async () => {
    const result = await global.orkas.invoke('videoCanvas.saveCopy', { cid: _cid, dir: _dir, file, name }).catch(() => null);
    if (result && result.ok) uiToast(_tr('saved'), { variant: 'success' });
    else if (!result || !result.cancelled) _warn(_tr('error.failed'));
  });

  /** The user's own pictures and every generated one, to pick from. */
  function _pictures() {
    const production = _production();
    return [...production.assets, ...production.shots.filter((card) => card.results.length)].map(_inputOf);
  }
  const _pictureIcon = (input) => (input.key.startsWith('shot:') ? 'sparkles' : input.kind === 'video' ? 'film' : 'image');

  /** The last entry of a menu of footage: a file of the user's own. */
  const _fromFile = (use, target = _target(), film = _filmKey()) => ({
    label: _tr('from_file'),
    icon: 'folder-open',
    onClick: async () => {
      const [asset] = await _importFiles(await _pickFiles(false), target);
      // Cuts share the imported file, but a matching scene id in another cut is a different shot.
      if (asset && _filmKey() === film) await use(asset);
    },
  });

  function _swapMenu(button, item) {
    const { card } = VM.takeOf(_production(), item);
    const target = _target();
    const show = (asset) => _showInstead(item, asset, target);
    _openMenu(_anchorEvent(button), [
      ..._pictures().filter((input) => input.key !== card.key).map((input) => ({ label: input.label, icon: _pictureIcon(input), onClick: () => show(input.asset_id) })),
      _fromFile(show),
    ]);
  }

  /** What the shot or still in the note can still be made from: images only for a still or for frames. */
  function _useMenu(button) {
    const key = _noteKey;
    const maker = _currentMaker();
    const item = _itemOf(key);
    if (!maker && !item) return;
    const onlyImages = (made) => made.kind === 'image' || made.method === 'frames';
    const uses = maker ? maker.uses : VM.shotUses(_production(), _video(), item, _remakeOf(item));
    const inputs = VM.inputCandidates(_pictures(), {
      imagesOnly: !!maker && onlyImages(maker),
      exclude: [...uses.map((use) => use.key), ...(maker && maker.card ? [maker.card.key] : [])],
    });
    // The note can be another card's by the time a file is in.
    const add = (source) => {
      const now = _itemOf(key);
      const why = now ? _cannotUse(now, source) : null;
      if (why !== null) return void (why ? _warn(why) : _use(now, source));
      const made = _currentMaker(key);
      if (made && onlyImages(made) && source.kind !== 'image') _warn(_tr('drop_image_only'));
      else if (made) _addUse(made, source);
    };
    _openMenu(_anchorEvent(button), [
      ...inputs.map((input) => ({ label: input.label, icon: _pictureIcon(input), onClick: () => add(input) })),
      _fromFile((asset) => add(_inputOf(VM.cardOfAsset(_production(), asset)))),
    ]);
  }

  function _shotMenu(item) {
    const locked = _readOnlyItem(item) || _isMoving(item);
    const index = _positionOf(item.key) - 1;
    const picture = _pictureOf(item);
    const inFilm = index >= 0;
    const film = inFilm && _canPlace();
    const media = item.kind === 'scene' ? item.scene.media_path : item.kind === 'shot' ? _stillOf(item.card).media_path : '';
    return [
      ...(inFilm ? [
        { label: _tr('take_out'), icon: 'arrow-right', disabled: locked || !film || (item.kind === 'scene' && _video().scenes.length < 2), onClick: () => _takeOut(item) },
        { label: _tr('move_earlier'), disabled: locked || !film || index === 0, onClick: () => _nudge(item, -1) },
        { label: _tr('move_later'), disabled: locked || !film || index === _items().length - 1, onClick: () => _nudge(item, 1) },
      ] : []),
      ...(picture ? [{ label: _tr('preview'), separatorBefore: inFilm, onClick: () => _openShot(item) }] : []),
      ...(item.scene && item.scene.trim ? [{ label: _tr('trim'), disabled: locked, onClick: () => _openPage('trim') }] : []),
      ...(media ? [{ label: _tr('download'), onClick: () => _saveCopy(media, _titleOf(item)) }] : []),
      ...(item.kind === 'draft' || item.kind === 'removed' ? [] : [{ label: _tr('say_to_agent'), onClick: () => _sayAboutItem(item) }]),
      ...(item.kind === 'draft' ? [{ label: t('common.delete'), danger: true, disabled: locked, onClick: () => _removeDraft(item.draft) }] : []),
      ...(item.kind === 'shot' ? [{ label: t('common.delete'), danger: true, disabled: locked, onClick: () => _removeFootage(item.card) }] : []),
      ...((item.kind === 'removed' || item.kind === 'scene') ? [{
        label: t('common.delete'), danger: true, onClick: () => _deleteShot(item),
        disabled: locked || !_canPlace() || (inFilm && _video().scenes.length < 2),
      }] : []),
    ];
  }

  function _footageMenu(card) {
    const locked = _locked();
    const say = { label: _tr('say_to_agent'), onClick: () => _sayAboutCard(card) };
    if (card.key === VM.PRODUCT_CARD_KEY) return [say];
    const source = _inputOf(card);
    return [
      { label: _tr('preview'), onClick: () => _openMedia(_mediaOf(card).media_path) },
      { label: _tr('new_shot.from'), disabled: locked, onClick: () => _addShot('video', source) },
      { label: _tr('new_shot.image_from'), disabled: locked || source.kind !== 'image', onClick: () => _addShot('image', source) },
      { label: _tr('replace'), disabled: locked, onClick: () => _replaceAsset(source.asset_id) },
      say,
      { label: t('common.delete'), danger: true, disabled: locked, onClick: () => _removeFootage(card) },
    ];
  }

  async function _removeFootage(card) {
    const target = _target();
    // A generated result was paid for, and only this row leads back to it.
    if (card.results && !await uiConfirmDanger({
      message: _tr('delete_result_confirm'), dangerLabel: t('common.delete'), cancelLabel: t('common.cancel'),
    })) return;
    await _edit({ kind: 'remove_asset', asset: _assetIdOf(card) }, target);
  }

  function _filmMenu() {
    const target = _target();
    const video = _video();
    const board = video && video.board && _boards;
    const version = _version();
    const openBoard = (mode) => () => { _quiet(); return _boards.open(video, mode, _el('video-canvas-menu')); };
    return [
      {
        label: _tr('upload_footage'), icon: 'folder-open', disabled: _locked(),
        onClick: async () => { await _importFiles(await _pickFiles(true), target); },
      },
      ...(board ? [
        { label: _tr('board.expand'), icon: 'layout-grid', separatorBefore: true, onClick: openBoard('shots') },
        { label: _tr('board.docs'), icon: 'book-open', onClick: openBoard('docs') },
        { label: _tr('board.style'), icon: 'palette', onClick: openBoard('style') },
        ...(version ? [{ label: _tr('board.compare'), icon: 'film', onClick: openBoard('compare') }] : []),
      ] : []),
      // These only fill the composer, so they stay while an Agent works. A video made with ffmpeg
      // alone has no timeline but can still be made again (2026-11-16).
      ...(video && (video.id || version) ? [{ label: _tr('another_version'), separatorBefore: true, onClick: () => _askAnotherVersion(video) }] : []),
      ...(video ? [{ label: _tr('say_to_agent'), onClick: () => _sayAboutCard(video) }] : []),
    ];
  }

  function _versionMenu(button) {
    const video = _video();
    const shown = _version();
    const latest = video.versions[video.versions.length - 1];
    _openMenu(_anchorEvent(button), [
      ...video.versions.toReversed().map((version) => ({
        label: version === latest ? _tr('version_latest', { id: _versionName(version) }) : _versionName(version),
        trailingIcon: version === shown ? 'check' : undefined,
        onClick: () => { _pickedVersion.set(_filmKey(), version.id); _render(); },
      })),
      { label: _tr('download'), icon: 'download', separatorBefore: true, onClick: () => _saveCopy(shown.media_path, video.label) },
    ]);
  }

  async function _replaceAsset(assetId, target = _target()) {
    // Said before a file is picked, so nothing is imported for a swap that cannot happen.
    if (VM.placedByPage(_production(), assetId)) return void _warn(_tr('error.page_picture'));
    const [next] = await _importFiles(await _pickFiles(false), target);
    if (next && next !== assetId) await _edit({ kind: 'replace_asset', asset: assetId, with: next }, target);
  }

  async function _pickResult(asset) {
    const item = _itemOf(_noteKey);
    const card = item ? (item.kind === 'shot' ? item.card : (VM.takeOf(_production(), item) || {}).card) : _cardOf(_noteKey);
    if (!card) return;
    const target = _target();
    const at = `${target.dir}|${card.key}`;
    const before = _stillShown.get(at);
    _stillShown.set(at, asset);
    const take = card.results.find((result) => result.asset_id === asset);
    if (card.results.some((result) => result.used_in > 0) && !(take && take.used_in > 0)) {
      if ((await _edit({ kind: 'use_result', asset }, target)).ok || !_acceptsTarget(target)) return;
      // The film still shows the one before.
      if (before === undefined) _stillShown.delete(at);
      else _stillShown.set(at, before);
    }
    _render();
  }

  /** An action pressed again before it is answered is still the one press. */
  async function _once(name, work) {
    if (_pressed.has(name)) return;
    _pressed.add(name);
    try {
      await work();
    } finally {
      _pressed.delete(name);
    }
  }

  const _noteItem = () => _itemOf(_noteKey);
  const _actions = {
    card: (button, event) => {
      const { card } = button.dataset;
      const item = _itemOf(card);
      if (item && item.kind !== 'draft' && _positionOf(card) && !_locked() && (event.shiftKey || event.metaKey || event.ctrlKey || _picked.size > 1)) return _pick(card);
      return _openNote(card, { focus: event.detail === 0 });
    },
    pick: (button) => _pick(button.dataset.card),
    'footage-more': () => { _allFootage = true; _render(); },
    upload: () => _filmMenu()[0].onClick(),
    versions: _versionMenu,
    'shot-add': () => (_video().scenes.length ? _addShot() : _prefillComposer({ full: _tr('say.add_shot', { name: _video().label }), production: _video().label })),
    'film-play': _togglePlay,
    'film-mute': () => { const film = _film(); _bigScreenMuted = !film.muted; film.muted = _bigScreenMuted; if (_solo) _solo.media.muted = _bigScreenMuted; },
    'shot-play': (button) => _playShot(button.dataset.card),
    'film-open': () => { _openMedia(_version().media_path); },
    unlink: (button) => _unlink(_itemOf(button.dataset.card)),
    'note-menu': (button) => { const item = _noteItem(); _openMenu(_anchorEvent(button), item ? _shotMenu(item) : _footageMenu(_cardOf(_noteKey))); },
    'note-back': () => {
      // Back to the row that opened the page; trimming is opened from the menu.
      const row = `[data-action="${_page}"]`;
      _page = 'main';
      _drawNote();
      (_noteEl().querySelector(row) || _noteEl().querySelector('[data-action="note-menu"]'))?.focus({ preventScroll: true });
    },
    settings: () => _openPage('settings'),
    words: () => _openPage('words'),
    set: (button) => {
      const { setting, value } = button.dataset;
      return _currentMaker()?.set({ [setting]: setting === 'audio' ? value === 'true' : value });
    },
    'settings-reset': () => {
      const maker = _currentMaker();
      return maker.set(maker.draft ? NEW_SHOT_SETTINGS
        : { choice: undefined, resolution: undefined, audio: undefined, method: undefined });
    },
    'trim-save': () => {
      const item = _noteItem();
      const [start, end] = ['from', 'to'].map((edge) => _noteEl().querySelector(`[data-trim="${edge}"]`).valueAsNumber);
      if (!(start >= 0 && end > start)) return _warn(_tr('error.invalid'));
      const target = _target();
      const made = VM.takeOf(_production(), item);
      _actions['note-back']();
      return _once('trim-save', async () => {
        const result = await _edit({ kind: 'trim_clip', video: _video().id, scene: item.id, clip: item.scene.trim.clip, start, end }, target);
        if (result.ok && made && _acceptsTarget(target)) _forgetLength(made.take);
      });
    },
    shorter: () => _stepLength(-1),
    longer: () => _stepLength(1),
    'show-footage': (button) => _openNote(button.dataset.card),
    'use-add': _useMenu,
    'use-remove': (button) => { const item = _noteItem(); const user = item ? _userOf(item) : _currentMaker(); return user && _removeUse(user, button.dataset.card); },
    result: ({ dataset: { asset } }) => _once(`result:${asset}`, () => _pickResult(asset)),
    redo: () => { const maker = _currentMaker(); return maker && _change(maker.take, { again: true }); },
    'redo-cancel': () => { const maker = _currentMaker(); return maker && _forgetChange(maker.take); },
    make: _makeNow,
    swap: (button) => _swapMenu(button, _noteItem()),
    'put-back': () => _putIn(_noteItem()),
    'board-shot': (button) => _boards.open(_video(), 'edit', button, _noteItem().id),
    'open-board': (button) => _boards.open(_video(), 'shots', button),
    preview: () => _openMedia(_mediaOf(_cardOf(_noteKey)).media_path),
    update: _update,
    confirm: _confirm,
    download: () => _saveCopy(_version().media_path, _video().label),
    stop: () => {
      const run = _run();
      const video = _video();
      if (run) run.stopped = true;
      else if (_nextStep().kind === 'rendering') return global.orkas.invoke('videoCanvas.stopRender', { cid: _cid, dir: _dir, video: video.id });
      else return global.ConversationRuntime.abortConversation(_cid, { userInitiated: true });
      return _drawNext();
    },
    'review-preview': () => _openMedia(((_videoJob(_video()) || {}).review || {}).preview_path),
    'review-edit': () => _resolveDelivery('edit'),
    'review-deliver': () => _resolveDelivery('deliver'),
    'say-film': () => _sayAboutCard(_video()),
    'fix-with-agent': () => {
      const video = _video();
      _prefillComposer({ full: _tr('fix_text', { name: video.label, code: (_videoJob(video) || {}).code || '' }), production: video.label });
    },
    template: (button) => _prefillComposer({ full: _tr(`template.${button.dataset.template}_text`) }),
  };

  function _onClick(event) {
    if (_suppressClick) {
      _suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const button = event.target.closest('[data-action]');
    if (button) {
      const action = !button.disabled && _actions[button.dataset.action];
      if (!action) return;
      Promise.resolve().then(() => action(button, event)).catch((err) => {
        _failed(`canvas action failed: ${button.dataset.action}`, err);
        _warn(_tr('error.failed'));
      });
      return;
    }
    if (event.target.closest('.video-canvas-seek')) return;
    if (event.target.closest('.video-canvas-screen')) return void _togglePlay();
    if (_viewport().contains(event.target) && !event.target.closest('.video-canvas-card') && (_noteKey || _picked.size)) _closeNote();
  }

  function _onDoubleClick(event) {
    const face = event.target.closest('.video-canvas-face');
    if (!face) return;
    const item = _itemOf(face.dataset.card);
    if (item) return void _openShot(item);
    const card = _cardOf(face.dataset.card);
    _openMedia(card && _mediaOf(card).media_path);
  }

  // ── Pointer: pan, zoom, move shots, give footage to a shot ───────────

  /** Follow a press until release. Capture starts only once it is a drag, so a press that stays put
   *  is still an ordinary click on what is under it. Escape lets go without changing anything. */
  function _trackDrag(event, handlers) {
    const target = _target();
    const viewport = _viewport();
    const { pointerId, clientX: startX, clientY: startY } = event;
    let dragging = false;
    const stop = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
    };
    const finish = (up) => {
      stop();
      if (!dragging) return;
      _suppressClick = true;
      // A drag that ends over nothing clickable fires no click to swallow.
      setTimeout(() => { _suppressClick = false; }, 0);
      handlers.end(up && _acceptsTarget(target) ? up : null);
    };
    const onMove = (move) => {
      if (move.pointerId !== pointerId || !_acceptsTarget(target)) return;
      const dx = move.clientX - startX;
      const dy = move.clientY - startY;
      if (!dragging) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        dragging = true;
        try { viewport.setPointerCapture(pointerId); } catch (_) { /* the press already ended */ }
        handlers.start();
      }
      handlers.move(dx, dy, move);
    };
    const onUp = (up) => { if (up.pointerId === pointerId) finish(up); };
    const onCancel = (up) => { if (up.pointerId === pointerId) finish(null); };
    const onKey = (key) => {
      if (key.key !== 'Escape' || !dragging) return;
      key.preventDefault();
      key.stopPropagation();
      finish(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
  }

  function _startPan(event) {
    const origin = _view();
    _trackDrag(event, {
      start: () => _viewport().classList.add('is-panning'),
      move: (dx, dy) => _moveView({ ...origin, x: origin.x + dx, y: origin.y + dy }),
      end: () => _viewport().classList.remove('is-panning'),
    });
  }

  function _tip(event, text) {
    const tip = _el('video-canvas-tip');
    tip.hidden = !text;
    if (!text) return;
    tip.textContent = text;
    const stage = _stage().getBoundingClientRect();
    const x = Math.max(8, Math.min(event.clientX - stage.left + 16, stage.width - tip.offsetWidth - 8));
    tip.style.transform = `translate(${x}px, ${Math.min(event.clientY - stage.top + 22, stage.height - tip.offsetHeight - 8)}px)`;
  }

  function _dragging(on) {
    _stage().classList.toggle('is-dragging', on);
    _viewport().classList.toggle('is-dragging', on);
    if (!on) _tip(null, '');
    _drawLines();
  }

  const _within = (point, spot, pad) => point.x >= spot.x - pad && point.x <= spot.x + spot.width + pad
    && point.y >= spot.y - pad && point.y <= spot.y + spot.height + 34;

  /** Footage dropped on a shot is given to it. The card stays put; a small picture follows. */
  function _startFootageDrag(event, card) {
    const source = _inputOf(card);
    const carry = _el('video-canvas-carry');
    const shots = [..._items(), ..._spares()].filter((item) => item.kind !== 'removed' && item.kind !== 'shot' && item.kind !== 'plan');
    let over = null;
    const aim = (item) => {
      if (over) _nodes.get(over.key)?.classList.remove('is-target');
      over = item;
      if (over && _cannotUse(over, source) === '') _nodes.get(over.key)?.classList.add('is-target');
    };
    _trackDrag(event, {
      start: () => {
        for (const item of shots) if (_cannotUse(item, source) === '') _nodes.get(item.key)?.classList.add('can-take');
        carry.innerHTML = _mediaHtml({ path: _mediaOf(card).media_path, kind: source.kind }, '');
        _startLazyMedia(carry);
        carry.hidden = false;
        _dragging(true);
      },
      move: (_dx, _dy, move) => {
        const stage = _stage().getBoundingClientRect();
        carry.style.transform = `translate(${move.clientX - stage.left - 48}px, ${move.clientY - stage.top - 34}px)`;
        const point = _boardPoint(move);
        const found = shots.find((item) => _within(point, _spotOf(item.key), 6)) || null;
        if (found !== over) aim(found);
        _tip(move, found ? _cannotUse(found, source) || _tr('drop_use') : _tr('drop_on_shot'));
      },
      end: (up) => {
        const item = over;
        aim(null);
        for (const node of _nodes.values()) node.classList.remove('can-take');
        carry.hidden = true;
        carry.innerHTML = '';
        _dragging(false);
        if (!up || !item || _cannotUse(item, source) !== '') return;
        _openNote(item.key);
        _use(item, source);
      },
    });
  }

  /** A shot dragged along the film changes its place; dragged off it, it is out, and back again. */
  function _startShotDrag(event, item, node) {
    const spot = _spotOf(item.key);
    const press = _boardPoint(event);
    const inFilm = _positionOf(item.key) > 0;
    const last = item.kind === 'scene' && _video().scenes.length < 2;
    let place = null;
    _trackDrag(event, {
      start: () => {
        node.classList.add('is-dragging');
        _dragging(true);
      },
      move: (_dx, _dy, move) => {
        const point = _boardPoint(move);
        node.style.transform = `translate(${point.x - (press.x - spot.x) * CARRIED}px, ${point.y - (press.y - spot.y) * CARRIED}px) scale(${CARRIED})`;
        place = VM.dropPlace(_layout, point.x, point.y);
        _drawCaret(place);
        _tip(move, place.outside ? (inFilm ? _tr(last ? 'error.last_scene' : 'drop_out') : '') : inFilm ? '' : _tr('put_back'));
      },
      end: (up) => {
        _nodes.get('caret')?.remove();
        _nodes.delete('caret');
        node.classList.remove('is-dragging');
        _dragging(false);
        const dropped = node.style.transform;
        _put(node, spot);
        if (!up || !place) return;
        // One on its way in or out waits where it was let go.
        const wait = () => { if (_isMoving(item)) node.style.transform = dropped; };
        if (place.outside) {
          if (inFilm && !last) _takeOut(item);
          wait();
          return;
        }
        if (!inFilm) {
          _putIn(item, place.index);
          wait();
          return;
        }
        const keys = _items().map((entry) => entry.key);
        const from = keys.indexOf(item.key);
        const to = place.index > from ? place.index - 1 : place.index;
        if (to !== from) _arrange(VM.moveInOrder(keys, item.key, to - from));
      },
    });
  }

  /** Where the shot being moved would go: a bar in the gap before it. */
  function _drawCaret(place) {
    const caret = _node('caret', 'video-canvas-caret');
    caret.hidden = !!place.outside;
    if (place.outside) return;
    const { columns, size, count } = _layout;
    // At the end of a row the bar stands after its last shot rather than at the start of the next.
    const ends = place.index > 0 && (place.index === (place.row + 1) * columns || (place.index === count && count % columns === 0));
    const at = _layout.slot(ends ? place.index - 1 : place.index);
    caret.style.height = `${size.height}px`;
    _put(caret, { x: at.x + (ends ? size.width + 8 : -8), y: at.y });
  }

  function _startSeek(event) {
    const seek = _nodes.get('screen').querySelector('.video-canvas-seek');
    const film = _film();
    const playing = !film.paused;
    const follow = (move) => {
      const rect = seek.getBoundingClientRect();
      _seekTo(Math.max(0, Math.min(1, (move.clientX - rect.left) / rect.width)) * _filmLength());
      _tick();
    };
    event.preventDefault();
    seek.focus({ preventScroll: true });
    follow(event);
    _trackDrag(event, { start: () => film.pause(), move: (_dx, _dy, move) => follow(move), end: () => { if (playing) film.play().catch(() => {}); } });
  }

  function _onPointerDown(event) {
    if (event.button !== 0) return;
    if (event.target.closest('.video-canvas-seek')) return void _startSeek(event);
    if (event.target.closest('.video-canvas-screen, .video-canvas-pick, .video-canvas-play, .video-canvas-cut, .video-canvas-tile, .video-canvas-heading button, .video-canvas-empty button')) return;
    const node = event.target.closest('.video-canvas-card');
    const key = node && node.dataset.key;
    const item = key && _itemOf(key);
    if (item && _isMoving(item)) return;
    const card = key && !item && key !== VM.PRODUCT_CARD_KEY ? _cardOf(key) : null;
    if (card && !_locked()) return void _startFootageDrag(event, card);
    if (item && _canPlace() && !_shotLocked(item) && item.kind !== 'plan' && !(item.kind === 'draft' && item.draft.kind === 'image')) return void _startShotDrag(event, item, node);
    _startPan(event);
  }

  function _onWheel(event) {
    if (!_production()) return;
    event.preventDefault();
    const view = _view();
    if (event.ctrlKey || event.metaKey) {
      const rect = _viewport().getBoundingClientRect();
      _moveView(VM.zoomAround(view, view.zoom * Math.exp(-event.deltaY * 0.01), event.clientX - rect.left, event.clientY - rect.top));
    } else _moveView({ ...view, x: view.x - event.deltaX, y: view.y - event.deltaY });
  }

  // ── Keyboard and fields ──────────────────────────────────────────────

  function _onKeyDown(event) {
    if (event.isComposing || event.keyCode === 229 || event.target.closest('.vc-review')) return;
    const field = event.target.closest('[data-draft-key]');
    if (field) {
      // A longer text takes new lines; a field of a single row saves on Enter.
      if (event.key === 'Enter' && field.rows === 1) {
        event.preventDefault();
        field.blur();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        // A new shot's words, and a finished shot's, are kept as they are typed.
        if (!['draft', 'prompt'].includes(field.dataset.commit)) {
          field.value = field.dataset.original;
          _forgetWords(field.dataset.draftKey);
        }
        // Leaves the field; a second Escape closes the note.
        _noteEl().focus({ preventScroll: true });
      }
      return;
    }
    if (event.key === 'Escape' && !event.defaultPrevented) {
      if (_page !== 'main') return void _actions['note-back']();
      if (_noteKey || _picked.size) {
        event.preventDefault();
        _closeNote();
      }
      return;
    }
    const seek = event.target.closest('.video-canvas-seek');
    if (seek) {
      const step = { ArrowLeft: -1, ArrowRight: 1, ArrowDown: -1, ArrowUp: 1 }[event.key];
      if (!step && event.key !== 'Home' && event.key !== 'End') return;
      event.preventDefault();
      _seekTo(event.key === 'Home' ? 0 : event.key === 'End' ? _filmLength() : _film().currentTime + step);
      return;
    }
    if (event.target !== _viewport() || !_layout) return;
    const view = _view();
    const zoomTo = (zoom) => { const { width, height } = _size(); _moveView(VM.zoomAround(view, zoom, width / 2, height / 2)); };
    if (event.key === 'ArrowLeft') _moveView({ ...view, x: view.x + KEY_PAN_PX });
    else if (event.key === 'ArrowRight') _moveView({ ...view, x: view.x - KEY_PAN_PX });
    else if (event.key === 'ArrowUp') _moveView({ ...view, y: view.y + KEY_PAN_PX });
    else if (event.key === 'ArrowDown') _moveView({ ...view, y: view.y - KEY_PAN_PX });
    else if (event.key === '+' || event.key === '=') zoomTo(view.zoom * 1.2);
    else if (event.key === '-') zoomTo(view.zoom / 1.2);
    else if (event.key === '0') _fit();
    else if (event.key === ' ' && _film()) _togglePlay();
    else return;
    event.preventDefault();
  }

  function _onInput(event) {
    const field = event.target.closest('[data-draft-key]');
    if (!field) return;
    const key = field.dataset.draftKey;
    _drafts.set(key, { value: field.value, original: (_drafts.get(key) || {}).original ?? field.dataset.original });
    if (field.dataset.commit === 'draft') {
      clearTimeout((_promptSaves.get(key) || {}).timer);
      _promptSaves.set(key, { field, timer: setTimeout(() => { _saveDraftPrompt(field); }, SAVE_AFTER_TYPING_MS) });
    } else if (field.dataset.commit === 'prompt') {
      const maker = _currentMaker();
      if (maker && maker.take) _change(maker.take, { prompt: field.value });
    }
  }

  function _onComposed(event) {
    if (event.target !== _composing) return;
    _composing = null;
    if (!_drawAfterComposing) return;
    _drawAfterComposing = false;
    // Let the browser commit the final input before rendering the pending update.
    setTimeout(_render, 0);
  }

  function _onFocusOut(event) {
    // Being replaced by a refresh is not the user leaving the field.
    if (_patching) return;
    const field = event.target.closest('[data-draft-key]');
    if (field && !field.readOnly) _commit(field);
  }

  // ── Files and links ──────────────────────────────────────────────────

  /** Add files to the production, and show it with them: what is asked next stands on that. */
  async function _importFiles(files, target = _target()) {
    if (!_acceptsTarget(target) || !files.length || typeof global.orkas.importLocalFiles !== 'function') return [];
    _importing += 1;
    _render();
    const imported = await global.orkas.importLocalFiles('video_canvas', files, { cid: target.cid, targetDir: target.dir }).catch(() => null);
    _importing -= 1;
    if (!_acceptsTarget(target)) return [];
    await refresh();
    if (!_acceptsTarget(target)) return [];
    const results = (imported && imported.files) || [];
    const failed = results.filter((item) => !item.ok);
    if (imported && imported.ok === false) _warn(_tr('error.failed'));
    else if (failed.some((item) => item.reason === 'busy')) _warn(_tr('error.busy'));
    else if (failed.length) {
      const over = failed.filter((item) => item.reason === 'limit').length;
      _warn([failed.length > over && _tr('import_skipped', { n: failed.length - over }),
        over && _tr('import_limit', { n: over, max: results.length - over })].filter(Boolean).join(' '), 8000);
    }
    return results.filter((item) => item.ok).map((item) => item.asset_id);
  }

  function _pickFiles(multiple) {
    return new Promise((resolve) => {
      const input = _el('video-canvas-file');
      input.value = '';
      input.multiple = !!multiple;
      input.onchange = () => resolve([...input.files]);
      input.oncancel = () => resolve([]);
      input.click();
    });
  }

  const _hasFiles = (event) => !!event.dataTransfer && [...event.dataTransfer.types].includes('Files');

  function _onDragOver(event) {
    if (!_hasFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
    _stage().classList.add('is-file-over');
  }

  function _onDragLeave(event) {
    if (!_stage().contains(event.relatedTarget)) _stage().classList.remove('is-file-over');
  }

  async function _onDrop(event) {
    if (!_hasFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    _stage().classList.remove('is-file-over');
    const files = [...event.dataTransfer.files];
    if (!files.length) return;
    if (!_production()) {
      // Nothing to add them to yet: they go with the message that starts one.
      if (typeof _chatAttachUpload === 'function') await _chatAttachUpload(_cid, event.dataTransfer.files, 'drop');
      return;
    }
    await _importFiles(files);
  }

  /** A right-click on open board shows what the panel's own menu does (decided 2026-11-11). */
  function _onContextMenu(event) {
    if (!_production() || event.target.closest('.video-canvas-card, .video-canvas-screen')) return;
    event.preventDefault();
    _openMenu(event, _filmMenu(), { scrollAnchor: _viewport() });
  }

  function _onPaste(event) {
    if (event.target.closest('input, textarea, [contenteditable="true"]')) return;
    const data = event.clipboardData;
    if (!data) return;
    if (data.files && data.files.length) {
      event.preventDefault();
      if (_production()) _importFiles([...data.files]);
      else if (typeof _chatAttachUpload === 'function') _chatAttachUpload(_cid, data.files, 'paste');
      return;
    }
    const url = VM.pastedUrl(data.getData('text/plain'));
    if (url) {
      event.preventDefault();
      _prefillComposer({ full: _tr('paste_link_text', { url }) });
    }
  }

  // ── Jobs ─────────────────────────────────────────────────────────────

  function _onJobEvent(event) {
    if (!event || !event.kind) return;
    const key = VM.jobKey(event);
    const ended = ['done', 'failed', 'stopped'].includes(event.status);
    const startKey = `${event.cid}|${key}`;
    const wait = ended ? _jobWaits.get(startKey) : null;
    if (wait) {
      _jobWaits.delete(startKey);
      wait.end(event);
    }
    if (event.status === 'stopped') {
      // A change made this update pointless. It has no outcome, and the next one starts afresh.
      if (event.cid !== _cid) return;
      _jobsHeard.add(key);
      _jobs.delete(key);
      _render();
      return;
    }
    const makes = event.kind === 'redo' || event.kind === 'new_shot';
    // An update makes its shots quietly and shows the film at the end.
    if (makes && event.status === 'done' && !(wait && wait.quiet)) {
      if (event.own_key) uiToast(_tr('redo_own_key_done'), { variant: 'info', timeoutMs: 8000 });
      uiToast(_tr(event.swapped ? 'take.done_swapped' : 'take.done_kept'), { variant: 'info', timeoutMs: 8000 });
    }
    if (event.cid !== _cid) return;
    _jobsHeard.add(key);
    if (event.status === 'done') {
      _jobs.delete(key);
      if (event.kind === 'render') _pickedVersion.delete(_filmKey({ cid: event.cid, dir: event.dir }, `video:${event.video_id}`));
      if (event.bundleIssue) {
        _warn(_tr(`board.${event.bundleIssue === 'failed' ? 'package_failed' : 'package_check'}`), 8000);
      } else if (!_isOpen() && event.kind === 'render') uiToast(_tr('updated'), { variant: 'success' });
      if (makes) {
        _forgetAnswers(PRICES);
        if (event.shot) _stillShown.delete(`${event.dir}|${event.shot}`);
      }
      if (event.kind === 'new_shot' && event.shot) {
        // The clip takes the new shot's place, and its open note.
        if (event.dir === _dir && _noteKey === event.shot) _noteKey = `shot:${event.shot.slice('draft:'.length)}`;
        _drafts.delete(`draft-prompt:${event.cid}|${event.dir}|${event.shot.slice('draft:'.length)}`);
      }
      const target = _target();
      const read = refresh();
      if (event.bundle || event.bundleIssue) {
        read.then(() => _acceptsTarget(target) && _boards?.published(event)).catch(() => {
          if (_acceptsTarget(target)) _warn(_tr('board.stale'));
        });
      }
      return;
    }
    _jobs.set(key, { ...event });
    // Let the user download the saved MP4 while a large ZIP is still being written.
    if (event.phase === 'package' && _isOpen()) refresh();
    if (event.status === 'failed' && !_isOpen()) _warn(_tr('status.failed'), 8000);
    _render();
  }

  // ── Open, close, conversation changes ────────────────────────────────

  function _setOpen(open) {
    const panel = _panel();
    const toggle = _el('video-canvas-toggle');
    if (!panel) return;
    if (open) global.ConversationInfo?.close();
    else _resize?.finish();
    panel.hidden = !open;
    if (open) {
      _hasUnseenChanges = false;
      _resize?.apply();
    }
    _updateReminder();
    if (toggle) {
      toggle.classList.toggle('is-active', open);
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
  }

  async function openStoryboard(cid, file, current) {
    if (!_boards || !cid || cid !== _cid) return false;
    const path = String(file).replaceAll('\\', '/');
    const match = path.match(/\/videos\/([\w-]+)\/direction\/(\d{6})\/storyboard\.html$/);
    if (!match) return false;
    const request = ++_openRequest;
    await refresh();
    if (request !== _openRequest || _cid !== cid || !current()) return false;
    for (const { production, video } of _films()) {
      const published = video && video.id === match[1] && video.board && video.board.page && video.board.page.replaceAll('\\', '/');
      if (!published || published.replace(/\/\d{6}\/storyboard\.html$/, `/${match[2]}/storyboard.html`) !== path) continue;
      if (published !== path && !await uiConfirm({
        title: _tr('board.latest'),
        message: `V${Number(match[2])} → V${video.board.number} · ${video.label}`,
        okLabel: _tr('board.latest'),
        cancelLabel: _tr('preview'),
      })) return false;
      if (request !== _openRequest || _cid !== cid || !current()) return false;
      _showFilm(production.dir, video.key);
      _setOpen(true);
      _render();
      return _boards.show(_video());
    }
    return false;
  }

  async function open(cid) {
    const request = ++_openRequest;
    _cid = cid;
    // Read before showing: the panel still holds what was rendered last.
    await refresh();
    if (request !== _openRequest || _cid !== cid) return;
    _setOpen(true);
    _render();
  }

  function pause() {
    _boards?.pause();
    _quiet();
  }

  function close() {
    _openRequest += 1;
    pause();
    _leaveNote();
    _composing = null;
    _drawAfterComposing = false;
    _closeSelects();
    _setOpen(false);
    _drawSay();
  }

  function _forgetConversation() {
    // Words typed into a new shot are saved where they were typed.
    for (const { field } of [..._promptSaves.values()]) _saveDraftPrompt(field);
    _finishStep();
    _step = null;
    _boards?.forget();
    _lifetime += 1;
    _data = null;
    _contentSignature = null;
    _hasUnseenChanges = false;
    _updateToggle();
    _noteKey = '';
    _page = 'main';
    _picked.clear();
    _showFilm('', '');
    _drawSay();
    const kept = [..._drafts].filter(([key]) => _unsavedWords.has(key));
    for (const known of [_jobs, _answers, _lastOptions, _stillShown, _drafts]) known.clear();
    for (const [key, draft] of kept) _drafts.set(key, draft);
  }

  /** Called when a conversation is shown: the toolbar button appears only where there is
   *  something for it, and the panel never carries over to another conversation. */
  async function probe(cid) {
    if (_cid !== cid) {
      if (_cid) close();
      _forgetConversation();
    }
    _cid = cid;
    await refresh();
  }

  /** A conversation was deleted, and the changes waiting on its canvas with it. */
  function forget(cid) {
    _pendingByCid.set(cid, new Map());
    _savePending(cid);
    _pendingByCid.delete(cid);
    _boards?.discard(cid);
    for (const [key, { target }] of [..._unsavedWords]) if (target.cid === cid) _unsavedWords.delete(key);
  }

  function notifyTurnEnd(cid) {
    if (!cid || cid !== _cid) return;
    clearTimeout(_turnEndTimer);
    _turnEndTimer = setTimeout(refresh, REFRESH_AFTER_TURN_MS);
  }

  /** An Agent started or stopped working here, so the canvas stops or resumes taking changes. */
  function notifyBusy(cid, busy) {
    if (!cid || cid !== _cid || !!busy === _lastBusy) return;
    _lastBusy = !!busy;
    if (_data) _data.busy = !!busy;
    _render();
    clearTimeout(_turnEndTimer);
    _turnEndTimer = setTimeout(refresh, REFRESH_AFTER_TURN_MS);
  }

  function _bind() {
    const stage = _stage();
    const viewport = _viewport();
    if (!stage || !viewport) return;
    _boards?.bind();
    // A board of shots is unreadable at the shared 30% default, so it opens as wide as the
    // conversation can spare and keeps a width of its own.
    _resize = global.TaskSidePanel?.bind('video-canvas-panel', 'video-canvas-resize', _scheduleLayout,
      { storageKey: 'orkas.videoCanvas.width', defaultWidth: (available) => available });
    if (typeof ResizeObserver === 'function') new ResizeObserver(_scheduleLayout).observe(viewport);
    _el('video-canvas-toggle')?.addEventListener('click', () => {
      if (_isOpen()) close();
      else open(_cid);
    });
    _el('video-canvas-close').addEventListener('click', close);
    _el('video-canvas-zoom-fit').addEventListener('click', _fit);
    _el('video-canvas-menu').addEventListener('click', (event) => _openMenu(_anchorEvent(event.currentTarget), _filmMenu()));
    _el('chat-shot-refs')?.addEventListener('click', (event) => { if (event.target.closest('button')) _closeNote(); });
    viewport.addEventListener('pointerdown', _onPointerDown);
    viewport.addEventListener('dblclick', _onDoubleClick);
    viewport.addEventListener('wheel', _onWheel, { passive: false });
    viewport.addEventListener('contextmenu', _onContextMenu);
    viewport.addEventListener('focusin', (event) => {
      const card = event.target.closest('.video-canvas-card');
      if (card && event.target.matches(':focus-visible')) _reveal(card.dataset.key);
    });
    stage.addEventListener('click', _onClick, true);
    stage.addEventListener('keydown', _onKeyDown);
    stage.addEventListener('input', _onInput);
    stage.addEventListener('compositionstart', (event) => { _composing = event.target; });
    stage.addEventListener('compositionend', _onComposed);
    stage.addEventListener('focusout', _onFocusOut);
    stage.addEventListener('dragenter', _onDragOver);
    stage.addEventListener('dragover', _onDragOver);
    stage.addEventListener('dragleave', _onDragLeave);
    stage.addEventListener('drop', _onDrop);
    stage.addEventListener('paste', _onPaste);
    global.addEventListener('i18n-change', () => {
      _boards?.locale();
      _updateReminder();
      _render();
    });
    if (global.orkas && typeof global.orkas.onPushEvent === 'function') {
      try { global.orkas.onPushEvent('conversations:video-canvas-job', _onJobEvent); }
      catch (_) { /* push channel unavailable in this build */ }
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _bind);
  else _bind();

  /** What waits in the chat changes what comes next. */
  function attachmentsChanged(cid) {
    _boards?.attachmentsChanged(cid);
    if (cid === _cid && _isOpen()) _drawNext();
  }

  global.VideoCanvas = { probe, open, openStoryboard, close, pause, refresh, refreshModelOptions, notifyTurnEnd, notifyBusy, subjectOf, clearSubject, attachmentsChanged, forget };
}(typeof window !== 'undefined' ? window : globalThis));
