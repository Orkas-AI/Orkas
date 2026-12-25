// Shared by the native picker and the automation editor. No file I/O.
(function () {
  const maxLength = 200;

  function safeName(name) {
    if (typeof name !== 'string') return '';
    // Cloud-synced tasks may use either platform's path separators.
    const base = name.split(/[\\/]/).filter(Boolean).pop()?.trim() || '';
    return base.startsWith('.') ? '' : base.slice(0, maxLength);
  }

  function plan(names, reserved = []) {
    const key = name => name.normalize('NFC').toLowerCase();
    const originals = names.map(safeName);
    // Explicit selections may replace saved files. Generated names must never
    // replace a saved file or take a later selection's original name.
    const used = new Set(reserved.map(name => key(safeName(name))));
    for (const name of originals) used.add(key(name));
    const next = new Map();
    return originals.map((name, index) => {
      const id = key(name);
      if (!next.has(id) || !name) {
        next.set(id, 2);
        return names[index];
      }
      let number = next.get(id);
      const dot = name.lastIndexOf('.');
      let candidate;
      do {
        const suffix = ' (' + number++ + ')';
        const room = maxLength - suffix.length;
        const ext = dot > 0 && name.length - dot < room ? name.slice(dot) : '';
        const stem = name.slice(0, Math.min(name.length - ext.length, room - ext.length));
        candidate = stem + suffix + ext;
      } while (used.has(key(candidate)));
      next.set(id, number);
      used.add(key(candidate));
      return candidate;
    });
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { safeName, plan };
  if (typeof window !== 'undefined') window.autoAttachmentNames = { plan };
})();
